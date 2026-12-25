'use client';

import GradientWaves from '@/components/GradientWaves';

/**
 * Portal backdrop: React Bits GradientWaves ("Silk": amplitude 2.2, swell 30) in white on the dark page,
 * as a band at the top that fades out downward. Decorative only. Mouse parallax and click ripples are
 * off so a working dashboard stays calm; the component itself pauses when off-screen or in a hidden
 * tab and holds still for people who prefer reduced motion.
 */
export default function SilkBackdrop() {
  return (
    <div aria-hidden="true" className="h-silk pointer-events-none absolute inset-x-0 top-0 -z-10 h-[min(560px,72svh)] print:hidden">
      <GradientWaves
        horizonColor="#0f1010"
        waveColor="#8d9097"
        crestColor="#f4f5f8"
        amplitude={2.2}
        swell={30}
        speed={0.25}
        brightness={1.15}
        opacity={0.85}
        grain={0.08}
        sheen={0.6}
        quality="medium"
        dpr={1}
        mouseInteraction={false}
        swellOnClick={false}
      />
    </div>
  );
}
