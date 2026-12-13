import React from 'react';
import { createRoot } from 'react-dom/client';
import ClipEditor from './ClipEditor';
import './clip-theme.css';
import './clip.css';

// The clip editor is its own renderer entry: it does not parse the main app,
// its pages, or the Agent UI. That is the difference between a fast window and
// waiting for the whole shell to boot just to show one video frame.
document.addEventListener('contextmenu', (event) => event.preventDefault());
document.addEventListener('dragstart', (event) => event.preventDefault());

createRoot(document.getElementById('root')!).render(<ClipEditor />);
