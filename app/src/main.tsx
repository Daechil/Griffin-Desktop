// GRIFFIN: decides who sees the first-run guide, so it must run before anything here writes to storage. Keep it first.
import { firstRun } from '@/griffin/guide/boot';
import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router';
// GRIFFIN: connect Phase 1 offline/download OriginalNames Tier 3 hook to Main-process AI nativeName
import { desktop } from '@/desktop';
import { registerTier3Resolver } from '@/griffin/originalNames';
import { activeAiModel, useGriffinTranslationSettings } from '@/griffin/lyrics/translationSettings';
import type { AiModelId } from '@/griffin/lyrics/types';
import { adoptFirstRun } from '@/griffin/guide/guideStore';
// GRIFFIN: sync UI locale with Electron Main for tray and dialogs
import { initDesktopLocaleSync } from '@/i18n';
import { queryClient } from '@/lib/queryClient';
import { routes } from '@/routes';
import '@/styles/global.css';

// GRIFFIN: sync initial language between renderer and Electron Main
void initDesktopLocaleSync();

// GRIFFIN: the first-run guide opens in AppShell once this is settled.
void firstRun.then(() => adoptFirstRun());

// GRIFFIN: Tier 3 resolver only runs on non-realtime/download opt-in (`allowTier3: true`), never blocking playback.
// P2-05: Snapshot (provider, model, settingsGeneration) at call start via contextProvider so upper caches & dedupe stay scoped.
if (desktop?.griffinClaude) {
  const claude = desktop.griffinClaude;
  registerTier3Resolver(
    async (title, artist, signal, context) => {
      if (signal?.aborted) return { kind: 'unavailable', retryLater: true };
      const settings = useGriffinTranslationSettings.getState();
      if (!settings.claudeEnabled) return { kind: 'unavailable', retryLater: true };
      const provider = context?.provider ?? settings.aiProvider;
      const model = (context?.model ?? activeAiModel(settings)) as AiModelId;
      const settingsGeneration = context?.settingsGeneration ?? settings.settingsGeneration;
      try {
        return await claude.nativeName({
          title,
          artist,
          provider,
          model,
          claudeEnabled: settings.claudeEnabled,
          settingsGeneration,
        });
      } catch {
        return { kind: 'unavailable', retryLater: true };
      }
    },
    () => {
      const settings = useGriffinTranslationSettings.getState();
      if (!settings.claudeEnabled) return null;
      return {
        provider: settings.aiProvider,
        model: activeAiModel(settings),
        settingsGeneration: settings.settingsGeneration,
      };
    },
  );
}

const router = createBrowserRouter(routes);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
