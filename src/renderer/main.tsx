import React from 'react';
import { createRoot } from 'react-dom/client';

function AppPlaceholder() {
  return (
    <main style={{ fontFamily: 'system-ui, sans-serif', padding: 24 }}>
      <h1>Agenti</h1>
      <p>Phase 1 Core Kernel &amp; Local MCP Server Ready. Phase 2 Workbench UI pending.</p>
    </main>
  );
}

const el = document.getElementById('root');
if (el) {
  createRoot(el).render(<AppPlaceholder />);
}
