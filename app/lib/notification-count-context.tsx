'use client';

import React, { createContext, useContext, useEffect, useState } from 'react';
import { supabase } from './supabaseClient';

type NotificationCountContextValue = {
  unreadCount: number;
  refreshUnreadCount: () => Promise<void>;
  decrementUnreadCount: () => void;
};

const NotificationCountContext =
  createContext<NotificationCountContextValue | undefined>(undefined);

export function NotificationCountProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const [unreadCount, setUnreadCount] = useState(0);

  async function fetchUnreadCount() {
    const {
      data: { user },
      error: userError,
    } = await supabase.auth.getUser();

    if (userError || !user) {
      return 0;
    }

    const { count, error } = await supabase
      .from('notifications')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .eq('read', false);

    if (error) {
      return 0;
    }

    return count ?? 0;
  }

  async function refreshUnreadCount() {
    setUnreadCount(await fetchUnreadCount());
  }

  function decrementUnreadCount() {
    setUnreadCount((prev) => (prev > 0 ? prev - 1 : 0));
  }

  useEffect(() => {
    let active = true;
    fetchUnreadCount().then((count) => {
      if (active) setUnreadCount(count);
    });
    return () => { active = false; };
  }, []);

  return (
    <NotificationCountContext.Provider
      value={{ unreadCount, refreshUnreadCount, decrementUnreadCount }}
    >
      {children}
    </NotificationCountContext.Provider>
  );
}

export function useNotificationCount() {
  const ctx = useContext(NotificationCountContext);
  if (!ctx) {
    throw new Error(
      'useNotificationCount must be used within NotificationCountProvider',
    );
  }
  return ctx;
}
