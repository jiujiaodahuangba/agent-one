import React from 'react';
import { createRoot } from 'react-dom/client';

function ToastPlaceholder() {
  return (
    <div style={{ fontFamily: 'system-ui, sans-serif', padding: 12 }}>
      Agenti Toast
    </div>
  );
}

const el = document.getElementById('root');
if (el) {
  createRoot(el).render(<ToastPlaceholder />);
}
