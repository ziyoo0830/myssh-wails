import React from 'react';
import { useApp } from '../store.js';

export default function ToastHost() {
  const s = useApp();
  const last = s.toasts[s.toasts.length - 1];
  return <div id="toast" className={last ? 'show' : ''}>{last ? last.message : ''}</div>;
}
