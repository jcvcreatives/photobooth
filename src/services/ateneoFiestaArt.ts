/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Self-contained high-resolution vector artwork of the Ateneo Fiesta 2026 emblem
 * (soaring blue/gold/magenta eagle, "Ateneo Fiesta 2026" festive calligraphy,
 * concentric ripple rings, and golden/purple/blue layered corner waves).
 * Embedded directly as a data URL so it renders with zero network latency in
 * 100% offline web mode and inside the Android .APK without ever breaking if
 * external attachment files are purged.
 */
export const ATENEO_FIESTA_2026_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600" width="600" height="600">
  <defs>
    <!-- "Ateneo" Royal-to-Cyan Blue Gradient -->
    <linearGradient id="ateneoBlueGrad" x1="0%" y1="15%" x2="100%" y2="85%">
      <stop offset="0%" stop-color="#38bdf8" />
      <stop offset="28%" stop-color="#0369a1" />
      <stop offset="62%" stop-color="#1d4ed8" />
      <stop offset="100%" stop-color="#0ea5e9" />
    </linearGradient>

    <!-- "Fiesta" Deep Violet-to-Magenta Gradient -->
    <linearGradient id="fiestaPurpleGrad" x1="0%" y1="90%" x2="95%" y2="10%">
      <stop offset="0%" stop-color="#c084fc" />
      <stop offset="22%" stop-color="#581c87" />
      <stop offset="58%" stop-color="#9333ea" />
      <stop offset="85%" stop-color="#d946ef" />
      <stop offset="100%" stop-color="#ec4899" />
    </linearGradient>

    <!-- "2026" Festive Gold Gradient -->
    <linearGradient id="yearGoldGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#f59e0b" />
      <stop offset="50%" stop-color="#eab308" />
      <stop offset="100%" stop-color="#facc15" />
    </linearGradient>

    <!-- Eagle Wing Blue Gradient -->
    <linearGradient id="eagleWingGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#7dd3fc" />
      <stop offset="55%" stop-color="#0284c7" />
      <stop offset="100%" stop-color="#1e40af" />
    </linearGradient>

    <!-- Eagle Body Magenta-Violet Gradient -->
    <linearGradient id="eagleBodyGrad" x1="20%" y1="0%" x2="80%" y2="100%">
      <stop offset="0%" stop-color="#f43f5e" />
      <stop offset="45%" stop-color="#a855f7" />
      <stop offset="100%" stop-color="#1e3a8a" />
    </linearGradient>

    <!-- Top-Left Gold Corner Wave Gradients -->
    <linearGradient id="tlGold1" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#f59e0b" />
      <stop offset="100%" stop-color="#fde047" />
    </linearGradient>

    <!-- Top-Right & Bottom-Left Purple Wave Gradient -->
    <linearGradient id="purpleWave" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#581c87" />
      <stop offset="60%" stop-color="#7e22ce" />
      <stop offset="100%" stop-color="#e9d5ff" />
    </linearGradient>

    <!-- Bottom-Right Blue Wave Gradient -->
    <linearGradient id="blueWave" x1="100%" y1="100%" x2="0%" y2="0%">
      <stop offset="0%" stop-color="#1e3a8a" />
      <stop offset="50%" stop-color="#0284c7" />
      <stop offset="100%" stop-color="#bae6fd" />
    </linearGradient>

    <filter id="softTextShadow" x="-10%" y="-10%" width="120%" height="120%">
      <feDropShadow dx="0" dy="3" stdDeviation="3" flood-color="#0f172a" flood-opacity="0.08" />
    </filter>
  </defs>

  <!-- Pure White Canvas Base -->
  <rect width="600" height="600" fill="#ffffff" />

  <!-- Subtle Concentric Ripple Circles in Background -->
  <g fill="none" stroke="#e2e8f0" stroke-width="1.35" opacity="0.85">
    <circle cx="300" cy="295" r="105" />
    <circle cx="300" cy="295" r="125" />
    <circle cx="300" cy="295" r="145" />
    <circle cx="300" cy="295" r="165" />
    <circle cx="300" cy="295" r="185" />
    <circle cx="300" cy="295" r="205" />
    <circle cx="300" cy="295" r="225" />
    <circle cx="300" cy="295" r="245" />
    <circle cx="300" cy="295" r="265" />
    <circle cx="300" cy="295" r="285" />
  </g>

  <!-- TOP-LEFT LAYERED GOLDEN YELLOW WAVES -->
  <g>
    <path d="M 0,0 L 295,0 C 260,42 215,48 175,85 C 130,126 108,195 45,212 C 22,218 8,215 0,210 Z" fill="#fef08a" opacity="0.65" />
    <path d="M 0,0 L 265,0 C 232,34 192,40 155,75 C 115,112 95,175 35,190 C 18,194 6,192 0,188 Z" fill="#fde047" opacity="0.8" />
    <path d="M 0,0 L 230,0 C 200,26 166,34 134,64 C 98,98 80,152 24,166 C 12,169 4,167 0,164 Z" fill="#facc15" />
    <path d="M 0,0 L 185,0 C 160,20 132,26 105,52 C 76,80 60,124 12,136 L 0,138 Z" fill="url(#tlGold1)" />
  </g>

  <!-- TOP-RIGHT LAYERED PURPLE / VIOLET WAVES -->
  <g>
    <path d="M 600,0 L 600,295 C 555,260 542,195 495,165 C 448,135 425,95 442,35 C 448,16 458,5 466,0 Z" fill="#f3e8ff" opacity="0.7" />
    <path d="M 600,0 L 600,260 C 562,228 552,172 510,145 C 468,118 448,82 464,26 C 469,11 477,3 484,0 Z" fill="#d8b4fe" opacity="0.8" />
    <path d="M 600,0 L 600,225 C 568,196 560,148 525,122 C 488,96 472,66 486,16 L 492,0 Z" fill="#9333ea" opacity="0.88" />
    <path d="M 600,0 L 600,185 C 574,160 568,120 540,98 C 510,75 498,48 510,0 Z" fill="url(#purpleWave)" />
  </g>

  <!-- BOTTOM-LEFT LAYERED VIOLET / MAGENTA WAVES -->
  <g>
    <path d="M 0,600 L 0,320 C 48,342 108,358 136,408 C 164,458 140,535 122,600 Z" fill="#ede9fe" opacity="0.75" />
    <path d="M 0,600 L 0,352 C 42,372 94,386 118,430 C 142,474 122,542 105,600 Z" fill="#c084fc" opacity="0.82" />
    <path d="M 0,600 L 0,386 C 35,402 80,415 100,452 C 120,490 102,550 88,600 Z" fill="#7e22ce" opacity="0.9" />
    <path d="M 0,600 L 0,425 C 28,438 64,448 80,478 C 96,508 82,558 70,600 Z" fill="#581c87" />
  </g>

  <!-- BOTTOM-RIGHT LAYERED SKY / COBALT BLUE WAVES -->
  <g>
    <path d="M 600,600 L 310,600 C 345,565 408,558 446,512 C 484,466 512,388 575,382 C 586,381 594,383 600,386 Z" fill="#e0f2fe" opacity="0.75" />
    <path d="M 600,600 L 340,600 C 372,570 426,564 462,522 C 496,482 522,412 580,406 L 600,408 Z" fill="#7dd3fc" opacity="0.85" />
    <path d="M 600,600 L 375,600 C 404,575 450,570 482,535 C 512,500 536,438 588,432 L 600,433 Z" fill="#38bdf8" opacity="0.92" />
    <path d="M 600,600 L 415,600 C 440,580 478,576 505,548 C 532,518 552,466 600,460 Z" fill="url(#blueWave)" />
  </g>

  <!-- SOARING ATENEO BLUE EAGLE (Center-Top above "Ateneo") -->
  <g transform="translate(348, 128)" filter="url(#softTextShadow)">
    <!-- Left Outspread Wing -->
    <path
      d="M -18,4 C -48,-10 -86,-22 -124,-24 C -118,-10 -106,-2 -92,4 C -104,6 -115,10 -122,16 C -105,19 -88,18 -72,15 C -82,20 -90,25 -95,30 C -72,30 -44,24 -18,16 Z"
      fill="url(#eagleWingGrad)"
    />
    <!-- Left Wing Upper Highlight -->
    <path
      d="M -16,0 C -45,-12 -82,-22 -124,-24 C -112,-14 -92,-7 -65,-2 C -46,1 -30,2 -16,0 Z"
      fill="#38bdf8"
    />
    <!-- Right Outspread Wing -->
    <path
      d="M 16,6 C 46,-2 84,-4 122,2 C 112,12 98,17 82,20 C 94,23 104,27 110,33 C 92,34 74,31 58,26 C 66,32 72,37 76,42 C 54,39 30,30 10,18 Z"
      fill="url(#eagleWingGrad)"
    />
    <!-- Right Wing Upper Highlight -->
    <path
      d="M 16,4 C 46,-2 84,-4 122,2 C 106,8 84,11 56,11 C 40,11 26,8 16,4 Z"
      fill="#38bdf8"
    />
    <!-- Tail Feathers Sweeping Bottom-Left -->
    <path
      d="M -12,18 C -26,28 -44,38 -62,44 C -54,48 -42,49 -30,45 C -36,51 -42,56 -46,60 C -28,56 -10,42 2,26 Z"
      fill="#1d4ed8"
    />
    <!-- Eagle Torso / Chest (Vibrant Magenta-to-Violet) -->
    <path
      d="M -18,6 C -8,-4 8,-6 18,2 C 22,12 14,26 -2,32 C -14,36 -22,24 -18,6 Z"
      fill="url(#eagleBodyGrad)"
    />
    <!-- Eagle Golden Head & Beak Facing Right -->
    <path
      d="M -2,-4 C 4,-14 18,-16 28,-10 C 34,-7 40,-6 45,-4 C 39,0 33,2 27,3 C 22,10 10,12 0,6 Z"
      fill="#facc15"
    />
    <!-- Golden Beak Tip -->
    <path d="M 34,-8 L 47,-4 L 33,0 Z" fill="#f59e0b" />
    <!-- Eagle Eye -->
    <circle cx="22" cy="-6" r="2.2" fill="#1e1b4b" />
  </g>

  <!-- "Ateneo" Calligraphic Display Lettering -->
  <g filter="url(#softTextShadow)">
    <!-- Decorative wave tilde over Ateneo -->
    <path
      d="M 335,176 C 345,168 356,168 365,174 C 374,180 384,180 394,172 C 386,184 374,185 364,179 C 355,173 345,174 335,176 Z"
      fill="#0284c7"
    />
    <text
      x="300"
      y="272"
      text-anchor="middle"
      font-family="Georgia, 'Times New Roman', serif"
      font-weight="900"
      font-style="italic"
      font-size="118"
      letter-spacing="-3"
      fill="url(#ateneoBlueGrad)"
    >
      Ateneo
    </text>
  </g>

  <!-- "Fiesta" Festive Brush Script Lettering + Top Flourish Bar -->
  <g filter="url(#softTextShadow)">
    <!-- Sweeping Magenta Top Crossbar Flourish over "Fiesta" -->
    <path
      d="M 212,296 C 275,282 375,282 448,294 C 456,296 462,302 458,308 C 446,300 370,295 220,306 Z"
      fill="#d946ef"
    />
    <text
      x="300"
      y="396"
      text-anchor="middle"
      font-family="Georgia, 'Times New Roman', serif"
      font-weight="900"
      font-style="italic"
      font-size="126"
      letter-spacing="-2"
      fill="url(#fiestaPurpleGrad)"
    >
      Fiesta
    </text>
  </g>

  <!-- "2026" Bold Golden Script -->
  <g filter="url(#softTextShadow)">
    <text
      x="300"
      y="476"
      text-anchor="middle"
      font-family="Georgia, 'Times New Roman', serif"
      font-weight="900"
      font-style="italic"
      font-size="68"
      letter-spacing="1"
      fill="url(#yearGoldGrad)"
    >
      2026
    </text>
  </g>
</svg>`;

export const ATENEO_FIESTA_2026_DATA_URL = `data:image/svg+xml;utf8,${encodeURIComponent(
  ATENEO_FIESTA_2026_SVG
)}`;
