// SPDX-License-Identifier: Apache-2.0
// livesearch-bridge admin panel: optional enhancements only. Every page works without this file. Loaded as a static
// asset (`script-src 'self'`, with SRI); no inline handlers, no HTML sinks (Trusted Types are enforced).
(() => {
  document.documentElement.classList.add('js');

  // Copy buttons: <button type="button" data-copy="<element id>" hidden>. Shown only when the clipboard API exists.
  const canCopy = Boolean(navigator.clipboard && window.isSecureContext);
  for (const button of document.querySelectorAll('button[data-copy]')) {
    if (!canCopy) continue;
    const target = document.getElementById(button.getAttribute('data-copy') || '');
    if (!target) continue;
    button.hidden = false;
    const label = button.textContent;
    button.addEventListener('click', () => {
      navigator.clipboard.writeText(target.textContent || '').then(
        () => {
          button.textContent = 'Copied';
          setTimeout(() => {
            button.textContent = label;
          }, 2000);
        },
        () => {
          button.textContent = 'Copy failed: select the text instead';
        },
      );
    });
  }

  // Destructive forms: <form data-confirm="Question?"> asks before it is sent. Without this script the server-side
  // confirmation step (a disclosure with its own button) is the only guard, and it is enough.
  for (const form of document.querySelectorAll('form[data-confirm]')) {
    form.addEventListener('submit', (event) => {
      if (!window.confirm(form.getAttribute('data-confirm') || 'Are you sure?')) event.preventDefault();
    });
  }
})();
