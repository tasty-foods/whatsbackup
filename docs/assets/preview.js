// Keep the current preview visible while the selected theme loads.
(() => {
  const picker = document.getElementById('palettes');
  const preview = document.getElementById('preview');
  const source = preview.getAttribute('src');
  let current = 0;
  picker.addEventListener('click', event => {
    const choice = event.target.closest('button');
    if (!choice) return;
    const request = ++current;
    const mode = choice.dataset.colour;
    const next = new Image();
    next.onload = () => {
      if (request !== current) return;
      preview.src = next.src;
      document.getElementById('full-size').href = next.src;
      document.documentElement.dataset.colour = mode;
      picker.querySelectorAll('button').forEach(button => button.setAttribute('aria-pressed', String(button === choice)));
      document.getElementById('preview-label').textContent = 'Sample archive';
    };
    next.onerror = () => {
      if (request === current) document.getElementById('preview-label').textContent = 'Preview unavailable. Try again.';
    };
    next.src = mode === 'emerald' ? source : source.replace('.webp', '-' + mode + '.webp');
  });
  picker.hidden = false;
})();
