import {createRoot} from 'react-dom/client';
import {registerSW} from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

const CURRENT_BUILD_ID =
  typeof __APP_BUILD_ID__ !== 'undefined' ? __APP_BUILD_ID__ : 'dev';

async function clearRuntimePageCache(): Promise<void> {
  if (typeof caches === 'undefined') return;
  try {
    await caches.delete('pages-cache');
  } catch {
    // ignore cache cleanup failures
  }
}

async function checkForNewDeployment(
  registration?: ServiceWorkerRegistration
): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }

  try {
    await registration?.update().catch(() => {});
    const resp = await fetch(`/version.json?t=${Date.now()}`, {
      cache: 'no-store',
      headers: {
        'Cache-Control': 'no-cache, no-store, must-revalidate',
        Pragma: 'no-cache',
      },
    });
    if (!resp.ok) return false;
    const data = (await resp.json()) as {buildId?: string};
    const latestBuildId = typeof data?.buildId === 'string' ? data.buildId.trim() : '';
    if (!latestBuildId || latestBuildId === 'dev' || latestBuildId === CURRENT_BUILD_ID) {
      return false;
    }

    const alreadyReloaded =
      window.sessionStorage.getItem('sr_reloaded_build') === latestBuildId;
    if (alreadyReloaded) return false;

    window.sessionStorage.setItem('sr_reloaded_build', latestBuildId);
    await clearRuntimePageCache();
    await registration?.update().catch(() => {});
    window.location.reload();
    return true;
  } catch {
    return false;
  }
}

if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  if (import.meta.env.DEV) {
    navigator.serviceWorker
      .getRegistrations()
      .then((regs) => Promise.all(regs.map((r) => r.unregister())))
      .catch(() => {});
  } else {
    const hadController = Boolean(navigator.serviceWorker.controller);
    let reloaded = false;
    let swRegistration: ServiceWorkerRegistration | undefined;

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloaded) return;
      reloaded = true;
      void clearRuntimePageCache().finally(() => {
        window.location.reload();
      });
    });

    const updateSW = registerSW({
      immediate: true,
      onNeedRefresh() {
        void clearRuntimePageCache().finally(() => {
          void updateSW(true);
        });
      },
      onRegisteredSW(_swUrl, registration) {
        if (!registration) return;
        swRegistration = registration;

        void checkForNewDeployment(registration);

        const triggerCheck = () => {
          void checkForNewDeployment(swRegistration);
        };

        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') {
            triggerCheck();
          }
        });
        window.addEventListener('focus', triggerCheck);
        window.addEventListener('pageshow', triggerCheck);
        window.addEventListener('online', triggerCheck);

        setInterval(triggerCheck, 30 * 1000);
      },
    });
  }
}

createRoot(document.getElementById('root')!).render(<App />);
