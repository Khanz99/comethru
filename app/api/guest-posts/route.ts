import { NextRequest, NextResponse } from 'next/server';
import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { createClient } from '@supabase/supabase-js';
import { Redis } from '@upstash/redis';
import { Ratelimit } from '@upstash/ratelimit';

export const runtime = 'nodejs';
const MAX_REQUEST_BYTES = 16384;
const MAX_POST_LENGTH = 1000;

function respond(status: number, message: string, headers: Record<string, string> = {}) {
  return NextResponse.json({ success: status === 202, message }, {
    status, headers: { 'Cache-Control': 'no-store', ...headers },
  });
}

export async function POST(request: NextRequest) {
  if (process.env.GUEST_POSTS_API_ENABLED !== 'true') {
    return respond(503, 'Guest posting is unavailable.');
  }
  try {
    const origin = process.env.GUEST_POST_ALLOWED_ORIGIN;
    const hostname = process.env.TURNSTILE_EXPECTED_HOSTNAME;
    const turnstileSecret = process.env.TURNSTILE_SECRET_KEY;
    const hmacSecret = process.env.GUEST_RATE_LIMIT_HMAC_SECRET;
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
    const redisUrl = process.env.UPSTASH_REDIS_REST_URL;
    const redisToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    if (!origin || !hostname || !turnstileSecret || !hmacSecret || !supabaseUrl || !serviceKey || !redisUrl || !redisToken) {
      return respond(503, 'Guest posting is unavailable.');
    }
    if (request.headers.get('origin') !== origin) return respond(403, 'Request not permitted.');
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return respond(415, 'Unsupported content type.');
    }
    const ip = request.headers.get('x-vercel-forwarded-for')?.trim();
    if (!ip || !isIP(ip)) return respond(503, 'Unable to verify request.');
    const identifier = createHmac('sha256', hmacSecret).update(ip).digest('hex');
    const limiter = new Ratelimit({
      redis: new Redis({ url: redisUrl, token: redisToken }),
      limiter: Ratelimit.slidingWindow(3, '1 h'),
      prefix: 'comethru:guest-posts', analytics: false, timeout: 0,
    });
    const limit = await limiter.limit(identifier);
    if (!limit.success) {
      return respond(429, 'Submission limit reached. Please try again later.', {
        'Retry-After': String(Math.max(1, Math.ceil((limit.reset - Date.now()) / 1000))),
      });
    }
    const reader = request.body?.getReader();
    if (!reader) return respond(400, 'Invalid request.');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let raw = '';
    let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_REQUEST_BYTES) {
          await reader.cancel();
          return respond(413, 'Request is too large.');
        }
        raw += decoder.decode(value, { stream: true });
      }
      raw += decoder.decode();
    } catch {
      return respond(400, 'Invalid request body.');
    } finally {
      reader.releaseLock();
    }
    let payload: unknown;
    try { payload = JSON.parse(raw); } catch { return respond(400, 'Invalid JSON.'); }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return respond(400, 'Invalid submission.');
    const data = payload as Record<string, unknown>;
    if (typeof data.body !== 'string' || typeof data.turnstileToken !== 'string') return respond(400, 'Invalid submission.');
    const body = data.body.trim();
    const token = data.turnstileToken.trim();
    if (!body || [...body].length > MAX_POST_LENGTH || body.includes('\u0000')) {
      return respond(400, 'Post must contain between 1 and 1000 characters.');
    }
    if (!token || token.length > 2048) return respond(400, 'Invalid verification token.');
    const verification = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: new URLSearchParams({ secret: turnstileSecret, response: token }),
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
    if (!verification.ok) return respond(503, 'Verification is unavailable.');
    const result = await verification.json();
    if (result.success !== true || result.hostname !== hostname || result.action !== 'guest_post') {
      return respond(403, 'Verification failed.');
    }
    const supabase = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { error } = await supabase.from('guest_post_submissions').insert({ body, status: 'pending' });
    if (error) {
      console.error('Guest submission insert failed.');
      return respond(503, 'Unable to accept submission.');
    }
    return respond(202, 'Your post has been submitted for moderation.');
  } catch {
    console.error('Guest submission service failed.');
    return respond(503, 'Guest posting is temporarily unavailable.');
  }
}
