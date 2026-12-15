/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useRef } from 'react';

interface ChristmasSnowfallProps {
  /** 'full' for attract/home screen, 'subtle' for secondary kiosk screens */
  intensity?: 'full' | 'subtle';
  /** Pause animation (e.g. during camera capture or when dimmed) */
  paused?: boolean;
  /** Extra CSS classes for positioning/z-index */
  className?: string;
}

interface Snowflake {
  x: number;
  y: number;
  radius: number;
  speedY: number;
  driftAmp: number;
  driftFreq: number;
  driftPhase: number;
  rotation: number;
  rotSpeed: number;
  opacity: number;
  isCrystal: boolean;
  depth: number; // 0 = far, 1 = mid, 2 = near
}

/**
 * 60fps GPU-friendly Christmas Snowfall overlay rendered via HTML5 Canvas.
 * Uses requestAnimationFrame so snowfall runs smoothly even inside Android APK WebView
 * when Battery Saver disables CSS @keyframes. Designed with crisp icy-blue rims +
 * bright white cores so flakes read clearly on both warm ivory/cream and dark backgrounds.
 */
export const ChristmasSnowfall: React.FC<ChristmasSnowfallProps> = ({
  intensity = 'full',
  paused = false,
  className = '',
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    if (paused) return;
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let rafId = 0;
    let width = 0;
    let height = 0;
    let dpr = 1;
    let flakes: Snowflake[] = [];
    let lastTime = performance.now();

    const targetCount = intensity === 'full' ? 68 : 32;

    const createFlake = (w: number, h: number, startRandomY: boolean): Snowflake => {
      const depthRoll = Math.random();
      const depth = depthRoll < 0.4 ? 0 : depthRoll < 0.8 ? 1 : 2;
      const isCrystal = depth >= 1 && Math.random() < (depth === 2 ? 0.52 : 0.3);

      const radius =
        depth === 0
          ? 2.2 + Math.random() * 2.0
          : depth === 1
          ? 3.8 + Math.random() * 3.0
          : 6.2 + Math.random() * 4.8;

      const speedY =
        depth === 0
          ? 24 + Math.random() * 18
          : depth === 1
          ? 42 + Math.random() * 24
          : 62 + Math.random() * 32;

      return {
        x: Math.random() * w,
        y: startRandomY ? Math.random() * h : -radius * 3 - Math.random() * 40,
        radius,
        speedY,
        driftAmp: 12 + Math.random() * 22,
        driftFreq: 0.45 + Math.random() * 0.75,
        driftPhase: Math.random() * Math.PI * 2,
        rotation: Math.random() * Math.PI * 2,
        rotSpeed: (Math.random() - 0.5) * 1.1,
        opacity:
          depth === 0
            ? 0.55 + Math.random() * 0.25
            : depth === 1
            ? 0.72 + Math.random() * 0.22
            : 0.85 + Math.random() * 0.15,
        isCrystal,
        depth,
      };
    };

    const resize = () => {
      const parent = canvas.parentElement;
      const rect = parent
        ? parent.getBoundingClientRect()
        : { width: window.innerWidth, height: window.innerHeight };
      width = Math.max(320, Math.round(rect.width || window.innerWidth));
      height = Math.max(320, Math.round(rect.height || window.innerHeight));
      dpr = Math.min(2, window.devicePixelRatio || 1);

      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      if (flakes.length === 0) {
        flakes = Array.from({ length: targetCount }, () => createFlake(width, height, true));
      } else {
        for (const f of flakes) {
          if (f.x > width) f.x = Math.random() * width;
          if (f.y > height) f.y = Math.random() * height;
        }
      }
    };

    const drawCrystalFlake = (
      context: CanvasRenderingContext2D,
      r: number,
      alpha: number
    ) => {
      const armLen = r * 1.35;
      const branchPos = armLen * 0.56;
      const branchLen = armLen * 0.38;

      // Subtle frosty blue outline so white snowflakes stay super crisp on light cream backgrounds
      context.lineCap = 'round';
      context.strokeStyle = `rgba(96, 165, 250, ${(alpha * 0.52).toFixed(3)})`;
      context.lineWidth = Math.max(2.0, r * 0.34);
      context.beginPath();
      for (let i = 0; i < 6; i++) {
        const a = (i * Math.PI) / 3;
        const cos = Math.cos(a);
        const sin = Math.sin(a);
        context.moveTo(0, 0);
        context.lineTo(cos * armLen, sin * armLen);

        const bx = cos * branchPos;
        const by = sin * branchPos;
        const leftA = a - 0.65;
        const rightA = a + 0.65;
        context.moveTo(bx, by);
        context.lineTo(bx + Math.cos(leftA) * branchLen, by + Math.sin(leftA) * branchLen);
        context.moveTo(bx, by);
        context.lineTo(bx + Math.cos(rightA) * branchLen, by + Math.sin(rightA) * branchLen);
      }
      context.stroke();

      // Bright snow-white crystalline core
      context.strokeStyle = `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
      context.lineWidth = Math.max(1.1, r * 0.18);
      context.stroke();

      // Center sparkle dot
      context.fillStyle = `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
      context.beginPath();
      context.arc(0, 0, Math.max(1.1, r * 0.22), 0, Math.PI * 2);
      context.fill();
    };

    const drawSoftFlake = (
      context: CanvasRenderingContext2D,
      r: number,
      alpha: number
    ) => {
      // Soft icy-blue outer rim for high contrast on warm ivory backgrounds
      context.fillStyle = `rgba(147, 197, 253, ${(alpha * 0.34).toFixed(3)})`;
      context.beginPath();
      context.arc(0, 0, r * 1.28, 0, Math.PI * 2);
      context.fill();

      // Crisp bright white snow orb
      context.fillStyle = `rgba(255, 255, 255, ${alpha.toFixed(3)})`;
      context.beginPath();
      context.arc(0, 0, r * 0.88, 0, Math.PI * 2);
      context.fill();
    };

    resize();
    window.addEventListener('resize', resize);

    let elapsedSec = 0;

    const tick = (now: number) => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        lastTime = now;
        rafId = requestAnimationFrame(tick);
        return;
      }

      const dt = Math.min(0.05, Math.max(0.001, (now - lastTime) / 1000));
      lastTime = now;
      elapsedSec += dt;

      ctx.clearRect(0, 0, width, height);

      // Gentle global winter breeze wave
      const globalWind = Math.sin(elapsedSec * 0.35) * 14;

      for (let i = 0; i < flakes.length; i++) {
        const f = flakes[i];
        f.y += f.speedY * dt;
        const sway = Math.cos(elapsedSec * f.driftFreq + f.driftPhase) * f.driftAmp;
        const drawX = f.x + sway + globalWind * (0.35 + f.depth * 0.3);
        f.rotation += f.rotSpeed * dt;

        // Fade smoothly near the very bottom edge
        const bottomFade = f.y > height - 48 ? Math.max(0, (height - f.y) / 48) : 1;
        const alpha = f.opacity * bottomFade;

        if (alpha > 0.02) {
          ctx.save();
          ctx.translate(drawX, f.y);
          if (f.isCrystal) {
            ctx.rotate(f.rotation);
            drawCrystalFlake(ctx, f.radius, alpha);
          } else {
            drawSoftFlake(ctx, f.radius, alpha);
          }
          ctx.restore();
        }

        if (f.y > height + f.radius * 3) {
          flakes[i] = createFlake(width, height, false);
        }
      }

      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(rafId);
      window.removeEventListener('resize', resize);
    };
  }, [intensity, paused]);

  if (paused) return null;

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className={`pointer-events-none select-none ${className}`}
    />
  );
};
