import { QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, RouterProvider } from 'react-router';
// GRIFFIN: connect Phase 1 offline/download OriginalNames Tier 3 hook to Main-process Claude nativeName
import { desktop } from '@/desktop';
import { registerTier3Resolver } from '@/griffin/originalNames';
import { useGriffinTranslationSettings } from '@/griffin/lyrics/translationSettings';
// GRIFFIN: sync UI locale with Electron Main for tray and dialogs
import { initDesktopLocaleSync } from '@/i18n';
import { queryClient } from '@/lib/queryClient';
import { routes } from '@/routes';
import '@/styles/global.css';

// GRIFFIN: sync initial language between renderer and Electron Main
void initDesktopLocaleSync();

// GRIFFIN: Tier 3 resolver only runs on non-realtime/download opt-in (`allowTier3: true`), never blocking playback.
if (desktop?.griffinClaude) {
  const claude = desktop.griffinClaude;
  registerTier3Resolver(async (title, artist, signal) => {
    if (signal?.aborted) return { kind: 'unavailable', retryLater: true };
    const { claudeEnabled, claudeModel } = useGriffinTranslationSettings.getState();
    if (!claudeEnabled) return { kind: 'unavailable', retryLater: true };
    try {
      return await claude.nativeName({ title, artist, model: claudeModel, claudeEnabled });
    } catch {
      return { kind: 'unavailable', retryLater: true };
    }
  });
}

const router = createBrowserRouter(routes);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
