'use strict';

// The globe is a still illustration. Keep its pattern identical when the
// window moves to another monitor or the user picks a different palette.
(() => {
  const canvas = document.getElementById('desk-orbit');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const root = canvas.closest('[data-theme]') || document.documentElement;
  const tau = Math.PI * 2;
  const { sin, cos } = Math;
  const radius = 111;
  let previous = '';

  function draw() {
    if (!canvas.clientWidth) return;
    const rgb = getComputedStyle(canvas).getPropertyValue('--phosphor').trim();
    const light = root.dataset.theme === 'light';
    const size = Math.min(960, Math.max(600, Math.ceil(canvas.clientWidth * devicePixelRatio / 120) * 120));
    const signature = [rgb, light, size].join('/');
    if (signature === previous) return;
    previous = signature;
    canvas.width = canvas.height = size;
    ctx.setTransform(size / 300, 0, 0, size / 300, size / 2, size / 2);

    const base = rgb.split(',').map(Number);
    if (base.length !== 3 || !base.every(Number.isFinite)) base.splice(0, base.length, 78, 235, 201);
    const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
    const ice = mix(base, [255, 255, 255], .64);
    const blue = mix(base, [base[2], base[0], base[1]], .34);
    const colour = (c, opacity) => 'rgba(' + c.join(',') + ',' + opacity + ')';
    const wash = (x, y, r, stops) => {
      const fill = ctx.createRadialGradient(x, y, 0, x, y, r);
      for (const [offset, tint, a] of stops) fill.addColorStop(offset, colour(tint, a));
      ctx.fillStyle = fill;
      ctx.fillRect(x - r, y - r, r * 2, r * 2);
    };
    const arc = (r, start, end, width, tint, a, tilt = 0, height = r) => {
      ctx.beginPath();
      ctx.ellipse(0, 0, r, height, tilt, start, end);
      ctx.lineWidth = width;
      ctx.strokeStyle = colour(tint, a);
      ctx.stroke();
    };

    // A transparent shell, soft outside the limb, with two open brackets.
    wash(0, 0, 150, [[0, blue, .04], [.54, blue, .09], [.68, base, .17],
      [.731, base, .26], [.742, ice, .32], [.749, base, .18], [.83, base, .06], [1, base, 0]]);
    for (const side of [0, Math.PI]) {
      arc(146, side - .88, side + .88, 1.6, base, .20);
      arc(146, side - .59, side + .55, 3.5, base, .54);
      for (let i = -29; i <= 29; i++) {
        const a = side + i * .047;
        if (i % 13 === 0) continue;
        arc(127, a, a + .018, 2.5, base, .12 + .11 * cos(5 * a) ** 2);
      }
    }
    ctx.globalCompositeOperation = light ? 'source-over' : 'lighter';
    arc(126, 0, tau, .72, ice, .31, -.91, 93);
    arc(119, -.9, 4.4, .45, base, .25, .9, 94);
    arc(radius, 0, tau, .6, ice, .38);
    arc(radius - 1, 3.55, 4.8, 1.3, base, .20);
    arc(radius - 1, .51, 1.62, 1, base, .22);

    // Project gently warped ribbons on a sphere. Each sample carries its
    // local tangent and depth so dust fans out along the surface, grows
    // denser at the horizon and falls into shadow on the far side.
    const dust = document.createElement('canvas');
    dust.width = dust.height = 600;
    const layer = dust.getContext('2d');
    const field = layer.createImageData(600, 600);
    const pixels = field.data;
    let seed = 46513;
    const random = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 4294967296);
    function ribbon(roll, tilt, phase, spread, tint) {
      const u = cos(roll), v = sin(roll), a = cos(tilt), b = sin(tilt);
      const samples = [];
      for (let i = 0; i <= 240; i++) {
        const angle = tau * i / 240;
        const lat = .13 * sin(3 * angle + phase) + .09 * cos(2 * angle - phase) + .035 * cos(5 * angle + phase);
        const x = cos(angle), y = sin(angle), p = cos(lat), q = sin(lat);
        const h = y * p * a - q * b, dh = -y * q * a - p * b;
        samples.push({
          x: x * p * u - h * v, y: x * p * v + h * u, z: y * p * b + q * a,
          dx: -x * q * u - dh * v, dy: -x * q * v + dh * u,
          width: spread * (.14 + .86 * sin(angle * 2 + phase) ** 2),
        });
      }
      for (let line = -5; line <= 5; line++) {
        const band = line / 5;
        ctx.beginPath();
        for (const s of samples) {
          const offset = band * s.width;
          const r = radius * (.99 - .5 * offset ** 2);
          ctx.lineTo(r * (s.x + s.dx * offset), r * (s.y + s.dy * offset));
        }
        ctx.lineWidth = line === 0 ? .68 : .36;
        ctx.strokeStyle = colour(tint, line === 0 ? .26 : .075 * (1 - .7 * Math.abs(band)));
        ctx.stroke();
      }
      for (const s of samples) {
        for (let i = 0; i < 20; i++) {
          const offset = (random() + random() - 1) * s.width * 1.55;
          const r = radius * (.99 - .5 * offset ** 2) - 3.5 * random() ** 3;
          const x = Math.round(300 + 2 * r * (s.x + s.dx * offset) + random() * 4 - 2);
          const y = Math.round(300 + 2 * r * (s.y + s.dy * offset) + random() * 4 - 2);
          const index = 4 * (y * 600 + x);
          pixels[index] = tint[0];
          pixels[index + 1] = tint[1];
          pixels[index + 2] = tint[2];
          pixels[index + 3] += (.54 + .43 * s.z) * (40 + 174 * random() ** 3);
        }
      }
    }
    ribbon(.31, .28, .8, .32, base);
    ribbon(2.5, .53, 1.2, .29, ice);
    ribbon(1.74, .77, 1.8, .28, blue);
    ribbon(-.46, .65, 2.6, .27, base);
    ribbon(.81, .87, 2.3, .19, blue);
    ribbon(-1.19, .98, 5.2, .20, base);
    layer.putImageData(field, 0, 0);
    ctx.drawImage(dust, -150, -150, 300, 300);

    // Folds in the two polar caps catch the strongest light.
    for (const side of [0, Math.PI]) {
      ctx.save();
      ctx.rotate(side);
      const beam = ctx.createLinearGradient(-88, 0, 100, 0);
      beam.addColorStop(0, colour(base, 0));
      beam.addColorStop(.22, colour(base, .86));
      beam.addColorStop(.53, colour(ice, .55));
      beam.addColorStop(.79, colour(blue, .96));
      beam.addColorStop(1, colour(base, 0));
      ctx.strokeStyle = beam;
      for (let i = -12; i <= 12; i++) {
        const d = i / 12;
        ctx.beginPath();
        ctx.moveTo(-89, -60);
        ctx.bezierCurveTo(-52, -129 + 15 * d, -1 + 11 * d, -63 - 17 * d, 87, -65);
        ctx.moveTo(-81, -53);
        ctx.bezierCurveTo(-22, -35 + 17 * d, -58 + 9 * d, -106, 9, -107);
        ctx.bezierCurveTo(61, -107 + 5 * d, 25 + 11 * d, -49, 97, -31);
        ctx.lineWidth = i === 0 ? .85 : .58;
        ctx.globalAlpha = (i === 0 ? .31 : .097) * (1 - Math.abs(d));
        ctx.stroke();
      }
      ctx.restore();
    }

    // Glints where the outer filaments overlap, elongated along the rim.
    for (const [angle, intensity, tint] of [[4.19, 1, base], [5.59, .89, blue], [1.13, .64, base], [2.52, .48, blue]]) {
      ctx.save();
      ctx.rotate(angle);
      ctx.globalAlpha = intensity * .82;
      ctx.scale(1, 1.65);
      wash(105, 0, 42, [[0, tint, .55], [.4, tint, .21], [1, tint, 0]]);
      wash(110, 0, 12, [[0, ice, .94], [.26, tint, .48], [1, tint, 0]]);
      ctx.scale(1, 2.5);
      wash(110, 0, 2.2, [[0, ice, 1], [1, ice, 0]]);
      ctx.restore();
    }
    ctx.globalCompositeOperation = 'destination-in';
    wash(0, 0, 150, [[0, base, 1], [.86, base, 1], [.98, base, .91], [1, base, 0]]);
  }

  // Avoid blocking the first paint of the input or redrawing twice while
  // the workspace restores the theme and the active screen.
  let pending = false;
  function schedule() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      draw();
    });
  }
  new ResizeObserver(schedule).observe(canvas);
  new MutationObserver(schedule).observe(root, { attributes: true, attributeFilter: ['data-palette', 'data-theme'] });
  schedule();
})();
