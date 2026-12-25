// The hosted demo and local fallback share a courier drawn entirely in memory.
const SIZE = 192;
const FLOOR = 180;
const COLUMNS = 5;
const rad = Math.PI / 180;

// Legs are [thigh, shin] in degrees from vertical, positive towards travel.
// One stride: contact, down, passing, up. Swap sides for the second step.
const stride = [
  [[36, 12], [-34, -66], -56, 45, 0, -7],
  [[42, -33], [-28, -110], -39, 28, 0, 2],
  [[5, -25], [16, -114], -12, -7, 0, 8],
  [[-24, -52], [67, -25], 32, -48, 9, 1],
];
const stance = [[-8, -14], [18, 5]];
// Near and far legs, arm swings, lift, scarf angle, body lean, breath, head tilt, hip spacing.
const clips = {
  idle: { duration: 260, poses: [
    [...stance, -22, 14, 0, -26, 0, 0, 0],
    [...stance, -25, 16, 0, -18, 0, 2, -2],
    [...stance, -22, 14, 0, -12, 0, 0, 0],
    [...stance, -19, 11, 0, -20, 0, -2, 2],
  ] },
  run: { duration: 85, poses: [false, true].flatMap(swap =>
    stride.map(([a, b, left, right, lift, tail]) => [
      ...(swap ? [b, a, right, left] : [a, b, left, right]), lift, tail, 12, 0, -6, 3,
    ])) },
  hit: { duration: 120, poses: [
    [...stance, 38, 60, 0, 12, -16, -3, -9],
    [...stance, 12, 34, 0, -6, -10, -5, 4],
    [...stance, -8, 20, 0, -32, 3, -3, 8],
  ] },
};

export function mockAtlas() {
  const frames = {};
  const animations = {};
  let index = 0;
  for (const [name, { duration, poses }] of Object.entries(clips)) {
    animations[name] = poses.map((_, i) => {
      const key = name + '_' + String(i).padStart(2, '0');
      const x = index % COLUMNS * SIZE;
      const y = Math.floor(index / COLUMNS) * SIZE;
      index++;
      frames[key] = {
        frame: { x, y, w: SIZE, h: SIZE }, rotated: false, trimmed: false,
        spriteSourceSize: { x: 0, y: 0, w: SIZE, h: SIZE }, sourceSize: { w: SIZE, h: SIZE },
        anchor: { x: 0.5, y: FLOOR / SIZE }, duration,
      };
      return key;
    });
  }

  return {
    meta: { image: 'mock-sheet.png', size: { w: COLUMNS * SIZE, h: Math.ceil(index / COLUMNS) * SIZE }, scale: '1' },
    assetType: 'character',
    frames, animations,
    inputs: {
      speed: { type: 'number', default: 0 },
      hit: { type: 'trigger' },
    },
    initial: 'idle',
    states: {
      idle: { animation: 'idle', loop: true },
      run: { animation: 'run', loop: true },
      hit: { animation: 'hit', loop: false, onEnd: 'idle' },
    },
    transitions: [
      { from: '*', to: 'hit', priority: 1, when: [{ input: 'hit', op: 'Trigger' }] },
      { from: 'idle', to: 'run', when: [{ input: 'speed', op: 'GreaterThan', value: 0 }] },
      { from: 'run', to: 'idle', when: [{ input: 'speed', op: 'Equals', value: 0 }] },
    ],
  };
}

function drawCourier(ctx, [near, far, frontArm, backArm, lift, tail, lean, breath, tilt, hips = 8]) {
  const ink = '#17152e';
  const rim = '#91fff0';
  const jade = '#188b91';
  const shade = '#254363';
  const red = '#f43e39';
  const gold = '#ffcc59';
  const ivory = '#fff5d9';
  ctx.lineJoin = ctx.lineCap = 'round';

  function paint(d, colour, width = 0, edge = ink) {
    const path = new Path2D(d);
    if (colour) {
      ctx.fillStyle = colour;
      ctx.fill(path);
    }
    if (width) {
      ctx.strokeStyle = edge;
      ctx.lineWidth = width;
      ctx.stroke(path);
    }
  }
  function at(x, y, angle, draw) {
    ctx.save();
    ctx.translate(x, y);
    ctx.rotate(angle * rad);
    draw();
    ctx.restore();
  }
  function segment(angle) {
    return [20 * Math.sin(angle * rad), 20 * Math.cos(angle * rad)];
  }
  function leg([thigh, shin]) {
    const [x, y] = segment(thigh);
    const [dx, dy] = segment(shin);
    return { x, y, foot: x + dx, depth: y + dy };
  }
  const a = leg(near);
  const b = leg(far);
  // The longest supporting leg sets hip height. Only flight lifts both boots.
  ctx.translate(0, FLOOR - 10 - Math.max(a.depth, b.depth) - lift);
  function boot({ x, y, foot, depth }, side) {
    at(side * hips, 0, 0, () => {
      const line = `M0 0 L${x} ${y} L${foot} ${depth}`;
      paint(line, null, 19);
      paint(line, null, 12, side < 0 ? '#495178' : shade);
      at(foot, depth, Math.max(0, 22 - depth) * 2, () => {
        paint('M-8 -10 H7 L9 -3 Q18 -2 18 8 H-9Z', shade, 4);
        paint('M-7 -8 H6 V-4 H-7Z', gold);
        paint('M-6 4 H15 V6 H-6Z', rim);
      });
    });
  }
  function arm(angle, side) {
    at(side * 17, -29, -angle - lean, () => {
      paint('M-9 0 Q0 -14 9 0 L11 22 H-10Z', side < 0 ? jade : shade, 4);
      paint('M-7 2 L-5 15 L-2 2Z', rim);
      at(0, 21, angle > 0 ? -58 : -27, () => {
        paint('M-8 -2 H8 L9 13 Q7 23 -4 19 Q-10 17 -8 -2Z', shade, 4);
        paint('M-7 0 H7 V5 H-7Z', gold);
        paint('M-6 8 L-5 14 L-2 8Z', rim);
      });
    });
  }

  boot(b, 1);
  boot(a, -1);
  at(0, 0, lean, () => {
    at(-16, -37 - breath, tail - lean, () => {
      paint('M0 -7 Q-22 4 -43 -6 L-58 -10 L-50 2 L-61 9 Q-48 5 -34 13 Q-15 18 0 6Z', red, 4);
      paint('M-53 -6 Q-26 3 -6 -5 Q-26 9 -49 -1Z', '#ff9961');
      paint('M-45 -4 L-39 9 L-34 11 L-40 -3Z', gold);
    });
    arm(backArm, 1);
    paint('M-17 -36 H17 L25 5 Q0 14 -25 4Z', jade, 4);
    paint('M14 -31 L22 4 L-17 4 L9 -6Z', shade);
    paint('M-20 0 L-16 -25 L-13 -20Z', rim);
    // Leather strap and sealed letter.
    paint('M14 -36 L-10 -4', null, 10);
    paint('M14 -36 L-10 -4', null, 5, '#da763d');
    at(-6, -4, 9, () => {
      paint('M-16 -11 H16 V10 H-16Z', '#c66037', 4);
      paint('M-14 -9 H14 V5 H-14Z', ivory);
      paint('M-14 -9 L0 1 L14 -9', null, 2, '#b46542');
      paint('M0 -5 L5 0 L0 5 L-5 0Z', red);
    });
    arm(frontArm, -1);
    at(0, -breath, 0, () => {
      paint('M-25 -46 L22 -45 Q35 -26 8 -23 L-23 -28Z', red, 4);
      paint('M-20 -35 Q2 -28 23 -34 Q15 -23 -20 -35', '#ff9961');
      at(3, -68, tilt, () => {
        // Hood, bone mask and lacquer markings.
        paint('M-41 -1 Q-42 -37 -5 -35 Q36 -35 37 5 Q35 37 -9 33 Q-42 32 -41 -1Z', shade, 4);
        paint('M-39 4 Q-40 -22 -21 -27 Q-36 -9 -32 14Z', rim);
        paint('M-33 4 Q-39 -16 -34 -47 L-10 -30 Q4 -34 16 -29 L35 -46 L34 -13 Q46 5 32 19 L12 32 Q-13 33 -33 4Z', ivory, 4);
        paint('M-32 2 Q-7 27 12 24 Q34 19 37 1 Q39 16 12 30 Q-11 30 -32 2', '#e4bba4');
        paint('M-30 -37 L-16 -26 L-29 -14Z M30 -36 L30 -17 L22 -26Z', red);
        paint('M7 -26 L13 -16 L8 -9 L1 -16Z M-30 1 L-16 9 L-28 7Z M36 0 L27 8 L35 6Z', red);
        paint('M-25 -11 Q-3 -8 0 5 Q-21 9 -25 -11 M17 4 Q18 -7 32 -11 Q31 6 17 4', ink);
        paint('M-15 -5 L-9 -2 L-10 3 L-14 1Z M23 -2 L27 -5 L26 1 L23 2Z', gold);
        paint('M4 12 Q10 9 16 12 L10 18Z', ink);
        paint('M-32 -39 L-32 -18 L-29 -28Z M-20 -21 L-9 -26 L-3 -25Z', '#fff');
      });
    });
  });
}

export function generateMockSheet() {
  const atlas = mockAtlas();
  const canvas = document.createElement('canvas');
  canvas.width = atlas.meta.size.w;
  canvas.height = atlas.meta.size.h;
  const ctx = canvas.getContext('2d');
  for (const [name, keys] of Object.entries(atlas.animations)) {
    keys.forEach((key, i) => {
      const { x, y } = atlas.frames[key].frame;
      ctx.save();
      ctx.translate(x + SIZE / 2, y);
      drawCourier(ctx, clips[name].poses[i]);
      ctx.restore();
    });
  }
  return { imageUrl: canvas.toDataURL('image/png'), atlas };
}
