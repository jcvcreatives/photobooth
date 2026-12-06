/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef } from 'react';
import {
  Sliders,
  Maximize,
  Download,
  Lock,
  AlertCircle,
} from 'lucide-react';
import { ScreenState, KioskTelemetry, RemoteKioskConfig } from '../types';
import { soundEffects } from '../services/soundEffects';
import { safeStorageGet, safeStorageSet } from '../services/storage';
import { cameraStreamService } from '../services/cameraStreamService';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

interface KioskNavBarProps {
  currentScreen: ScreenState;
  onNavigateScreen: (screen: ScreenState) => void;
  telemetry: KioskTelemetry;
  config: RemoteKioskConfig;
  onRequestAdmin: () => void;
}

let fullscreenRequestPendingUntil = 0;
let authorizedFullscreenExitUntil = 0;
let cameraPermissionSuspendActive = false;
let lastEditableInputInteractionUntil = 0;
let lastScrollOrSwipeUntil = 0;

function isEditableElement(el: Element | EventTarget | null): boolean {
  if (!el || typeof (el as HTMLElement).tagName !== 'string') return false;
  const htmlEl = el as HTMLElement;
  const tag = htmlEl.tagName.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || htmlEl.isContentEditable) {
    return true;
  }
  if (typeof htmlEl.closest === 'function') {
    return Boolean(htmlEl.closest('input, textarea, select, [contenteditable="true"]'));
  }
  return false;
}

function isAnyEditableElementFocused(): boolean {
  if (typeof document === 'undefined') return false;
  return isEditableElement(document.activeElement);
}

function blurActiveEditableElement(): void {
  try {
    if (typeof document === 'undefined') return;
    const activeEl = document.activeElement as HTMLElement | null;
    if (activeEl && isEditableElement(activeEl) && typeof activeEl.blur === 'function') {
      activeEl.blur();
    }
  } catch {
    // Ignore
  }
}

export function isCameraPermissionSuspendActive(): boolean {
  return cameraPermissionSuspendActive;
}

export function isDocumentFullscreen(): boolean {
  if (typeof document === 'undefined') return false;
  const doc = document as any;
  return !!(
    doc.fullscreenElement ||
    doc.webkitFullscreenElement ||
    doc.webkitCurrentFullScreenElement ||
    doc.mozFullScreenElement ||
    doc.msFullscreenElement ||
    doc.webkitIsFullScreen ||
    doc.fullScreen ||
    doc.mozFullScreen
  );
}

export function isRunningInIframe(): boolean {
  try {
    return typeof window !== 'undefined' && window.self !== window.top;
  } catch {
    return true;
  }
}

export function isStandaloneOrNativeApk(): boolean {
  try {
    if (typeof window === 'undefined') return false;
    if (window.location.protocol === 'file:' || Boolean((window as any).AndroidBridge)) {
      return true;
    }
    const isStandaloneDisplay =
      (typeof window.matchMedia === 'function' &&
        (window.matchMedia('(display-mode: standalone)').matches ||
          window.matchMedia('(display-mode: fullscreen)').matches)) ||
      (window.navigator as unknown as { standalone?: boolean }).standalone === true;
    return isStandaloneDisplay;
  } catch {
    return false;
  }
}

export function enterBrowserFullscreenApi(_forceImmediate: boolean = false): void {
  try {
    if (typeof document === 'undefined') return;
    // Do not enter HTML5 Fullscreen while the OS camera permission dialog is being displayed,
    // because iPadOS/iOS hides the native getUserMedia permission alert behind HTML5 Fullscreen.
    if (cameraPermissionSuspendActive || cameraStreamService.isAcquiringPermission()) return;
    // Never invoke HTML5 element.requestFullscreen() inside an already-fullscreen Android APK or installed standalone PWA,
    // because doing so causes Chromium to display a floating (X) exit button at the top of the screen.
    if (isStandaloneOrNativeApk() || isDocumentFullscreen()) return;

    const now = Date.now();
    if (!_forceImmediate && now < fullscreenRequestPendingUntil) {
      return;
    }

    // On iPadOS WebKit (Chrome / Safari), if an <input> remains focused when entering HTML5 Fullscreen,
    // iPadOS immediately kicks the page back out of Fullscreen. Always blur any active <input> first.
    blurActiveEditableElement();
    lastEditableInputInteractionUntil = 0;

    const docEl = document.documentElement as any;
    const bodyEl = document.body as any;
    const rootEl = document.getElementById('root') as any;
    const el = docEl || bodyEl || rootEl;

    const notifyFullscreenEntered = () => {
      fullscreenRequestPendingUntil = 0;
      authorizedFullscreenExitUntil = 0;
      safeStorageSet('jcv_fullscreen_locked', 'true');
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('jcv_native_fullscreen_entered'));
      }
    };

    const tryFallbackElementFullscreen = (targetEl: any) => {
      if (!targetEl) return;
      try {
        if (typeof targetEl.requestFullscreen === 'function') {
          const r = targetEl.requestFullscreen();
          if (r && typeof r.then === 'function') {
            r.then(notifyFullscreenEntered).catch(() => {});
          }
        } else if (typeof targetEl.webkitRequestFullscreen === 'function') {
          targetEl.webkitRequestFullscreen();
          window.setTimeout(notifyFullscreenEntered, 50);
        } else if (typeof targetEl.webkitRequestFullScreen === 'function') {
          targetEl.webkitRequestFullScreen();
          window.setTimeout(notifyFullscreenEntered, 50);
        } else if (typeof targetEl.webkitEnterFullscreen === 'function') {
          targetEl.webkitEnterFullscreen();
          window.setTimeout(notifyFullscreenEntered, 50);
        } else if (typeof targetEl.mozRequestFullScreen === 'function') {
          targetEl.mozRequestFullScreen();
          window.setTimeout(notifyFullscreenEntered, 50);
        } else if (typeof targetEl.msRequestFullscreen === 'function') {
          targetEl.msRequestFullscreen();
          window.setTimeout(notifyFullscreenEntered, 50);
        }
      } catch {
        // Ignore
      }
    };

    if (el) {
      fullscreenRequestPendingUntil = now + 400;
      const clearPending = () => {
        fullscreenRequestPendingUntil = 0;
      };

      if (typeof el.requestFullscreen === 'function') {
        try {
          const reqResult = el.requestFullscreen({ navigationUI: 'hide' });
          if (reqResult && typeof reqResult.then === 'function') {
            reqResult
              .then(() => {
                notifyFullscreenEntered();
                try {
                  const nav = navigator as any;
                  if (nav?.keyboard && typeof nav.keyboard.lock === 'function') {
                    nav.keyboard.lock(['Escape']).catch(() => {});
                  }
                } catch {
                  // Ignore
                }
              })
              .catch(() => {
                clearPending();
                tryFallbackElementFullscreen(docEl);
                if (!isDocumentFullscreen() && bodyEl) {
                  tryFallbackElementFullscreen(bodyEl);
                }
              });
          } else {
            window.setTimeout(notifyFullscreenEntered, 50);
          }
        } catch {
          clearPending();
          tryFallbackElementFullscreen(docEl);
          if (!isDocumentFullscreen() && bodyEl) {
            tryFallbackElementFullscreen(bodyEl);
          }
        }
      } else {
        tryFallbackElementFullscreen(el);
      }
    }

    try {
      if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
        window.scrollTo(0, 1);
      }
    } catch {
      // Ignore
    }

    const nav = navigator as any;
    if (nav?.wakeLock && typeof nav.wakeLock.request === 'function') {
      nav.wakeLock.request('screen').catch(() => {});
    }
  } catch {
    // Ignore if blocked by browser permissions
  }
}

export function exitBrowserFullscreenApi(): void {
  try {
    fullscreenRequestPendingUntil = 0;
    const nav = navigator as any;
    if (nav?.keyboard && typeof nav.keyboard.unlock === 'function') {
      nav.keyboard.unlock();
    }
    const doc = document as any;
    if (isDocumentFullscreen()) {
      if (typeof doc?.exitFullscreen === 'function') {
        const res = doc.exitFullscreen();
        if (res && typeof res.catch === 'function') {
          res.catch(() => {});
        }
      } else if (typeof doc?.webkitExitFullscreen === 'function') {
        doc.webkitExitFullscreen();
      } else if (typeof doc?.webkitCancelFullScreen === 'function') {
        doc.webkitCancelFullScreen();
      } else if (typeof doc?.mozCancelFullScreen === 'function') {
        doc.mozCancelFullScreen();
      } else if (typeof doc?.msExitFullscreen === 'function') {
        doc.msExitFullscreen();
      }
    }
  } catch {
    // Ignore
  }
}

/**
 * Temporarily exits HTML5 Fullscreen without triggering the jan27 password prompt
 * when the browser needs to display the native OS camera permission alert (which iPadOS hides behind Fullscreen).
 */
export function suspendFullscreenForCameraPermission(): void {
  cameraPermissionSuspendActive = true;
  authorizedFullscreenExitUntil = Date.now() + 60000;
  if (isDocumentFullscreen()) {
    exitBrowserFullscreenApi();
  }
}

/**
 * Ends the temporary camera-permission suspension and re-locks Fullscreen.
 */
export function resumeFullscreenAfterCameraPermission(): void {
  const wasSuspended = cameraPermissionSuspendActive;
  cameraPermissionSuspendActive = false;
  authorizedFullscreenExitUntil = 0;
  if (wasSuspended) {
    safeStorageSet('jcv_fullscreen_locked', 'true');
    enterBrowserFullscreenApi(true);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(
        new CustomEvent('jcv_fullscreen_lock_changed', {
          detail: { locked: true, hideMenu: true },
        })
      );
    }
  }
}

/**
 * Marks a hardware picker dialog (Bluetooth / USB device chooser or OS Bluetooth Settings) active
 * so Chrome/Android exiting HTML5 Fullscreen to show the Bluetooth dialog never triggers the jan27 modal
 * and never consumes transient user gesture activation prior to requestDevice().
 */
export function prepareForHardwarePickerDialog(): void {
  cameraPermissionSuspendActive = true;
  authorizedFullscreenExitUntil = Date.now() + 60000;
}

export function finishHardwarePickerDialog(): void {
  cameraPermissionSuspendActive = false;
  authorizedFullscreenExitUntil = 0;
}

export function lockKioskFullscreen(hideMenu: boolean = true): void {
  authorizedFullscreenExitUntil = 0;
  safeStorageSet('jcv_fullscreen_locked', 'true');
  // Call enterBrowserFullscreenApi() while transient user gesture activation is completely fresh
  if (!cameraPermissionSuspendActive) {
    enterBrowserFullscreenApi(true);
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('jcv_fullscreen_lock_changed', {
        detail: { locked: true, hideMenu },
      })
    );
  }
}

export function unlockKioskFullscreen(): void {
  cameraPermissionSuspendActive = false;
  authorizedFullscreenExitUntil = Date.now() + 2500;
  safeStorageSet('jcv_fullscreen_locked', 'false');
  exitBrowserFullscreenApi();
  if (typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('jcv_fullscreen_lock_changed', {
        detail: { locked: false, hideMenu: false },
      })
    );
  }
}

export const KioskNavBar: React.FC<KioskNavBarProps> = ({
  currentScreen,
  config,
  onRequestAdmin,
}) => {
  // Default to auto-fullscreen locked whenever the website is opened (online or offline)
  const [isMaximizedLocked, setIsMaximizedLocked] = useState<boolean>(() => {
    const saved = safeStorageGet('jcv_fullscreen_locked');
    if (saved === null) {
      safeStorageSet('jcv_fullscreen_locked', 'true');
      return true;
    }
    return saved !== 'false' || config.autoFullscreenLock !== false;
  });
  const [isTopMenuHidden, setIsTopMenuHidden] = useState<boolean>(() =>
    isDocumentFullscreen()
  );
  const [isNativeFullscreen, setIsNativeFullscreen] = useState<boolean>(() =>
    isDocumentFullscreen()
  );
  const [secretTapCount, setSecretTapCount] = useState(0);
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState(false);
  const [showExitPasswordModal, setShowExitPasswordModal] = useState(false);
  const [exitPasswordInput, setExitPasswordInput] = useState('');
  const [exitPasswordError, setExitPasswordError] = useState(false);

  const headerRef = useRef<HTMLElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const lastButtonActionTsRef = useRef<number>(0);
  const wasNativeFullscreenRef = useRef<boolean>(isDocumentFullscreen());
  const pendingStayFullscreenRef = useRef<boolean>(false);
  const showExitPasswordModalRef = useRef<boolean>(false);

  useEffect(() => {
    showExitPasswordModalRef.current = showExitPasswordModal;
  }, [showExitPasswordModal]);

  // Track touches/focus on any <input> or <textarea> AND track touch-scroll/swipe gestures.
  // On iPadOS Chrome, scrolling inside a modal can trigger iPadOS Chrome's "Swipe down to exit" fullscreen gesture;
  // tracking active scrolling and preventing downward overscroll at scrollTop === 0 stops the jan27 warning from popping up when scrolling!
  useEffect(() => {
    let startX = 0;
    let startY = 0;

    const recordEditableInteraction = (e: Event) => {
      if (isEditableElement(e.target)) {
        lastEditableInputInteractionUntil = Date.now() + 2500;
      }
    };

    const handleTouchStartCapture = (e: TouchEvent) => {
      if (isEditableElement(e.target)) {
        lastEditableInputInteractionUntil = Date.now() + 2500;
      }
      if (e.touches && e.touches.length > 0) {
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
      }
    };

    const handleTouchMoveCapture = (e: TouchEvent) => {
      if (!e.touches || e.touches.length === 0) return;
      const curX = e.touches[0].clientX;
      const curY = e.touches[0].clientY;
      const dx = Math.abs(curX - startX);
      const dy = Math.abs(curY - startY);
      const deltaY = curY - startY;

      if (dx > 6 || dy > 6) {
        lastScrollOrSwipeUntil = Date.now() + 2200;
      }

      // If in HTML5 Fullscreen, prevent downward overscroll ("pull down") at the top of a modal/page
      // so iPadOS Chrome does not interpret scrolling up inside a modal as "Swipe down to exit" fullscreen!
      if (isDocumentFullscreen() && deltaY > 4 && e.cancelable) {
        const targetEl = e.target as HTMLElement | null;
        const scrollableParent = targetEl?.closest?.(
          '[data-kiosk-scrollable="true"], [data-admin-scrollable="true"]'
        ) as HTMLElement | null;
        if (!scrollableParent || scrollableParent.scrollTop <= 1) {
          e.preventDefault();
        }
      }
    };

    const handleScrollCapture = () => {
      lastScrollOrSwipeUntil = Date.now() + 2200;
    };

    window.addEventListener('touchstart', handleTouchStartCapture, {
      capture: true,
      passive: true,
    });
    window.addEventListener('touchmove', handleTouchMoveCapture, {
      capture: true,
      passive: false,
    });
    window.addEventListener('scroll', handleScrollCapture, {
      capture: true,
      passive: true,
    });
    window.addEventListener('wheel', handleScrollCapture, {
      capture: true,
      passive: true,
    });
    window.addEventListener('pointerdown', recordEditableInteraction, {
      capture: true,
      passive: true,
    });
    window.addEventListener('mousedown', recordEditableInteraction, {
      capture: true,
      passive: true,
    });
    window.addEventListener('focusin', recordEditableInteraction, {
      capture: true,
      passive: true,
    });
    return () => {
      window.removeEventListener('touchstart', handleTouchStartCapture, { capture: true });
      window.removeEventListener('touchmove', handleTouchMoveCapture, { capture: true });
      window.removeEventListener('scroll', handleScrollCapture, { capture: true });
      window.removeEventListener('wheel', handleScrollCapture, { capture: true });
      window.removeEventListener('pointerdown', recordEditableInteraction, { capture: true });
      window.removeEventListener('mousedown', recordEditableInteraction, { capture: true });
      window.removeEventListener('focusin', recordEditableInteraction, { capture: true });
    };
  }, []);

  // When the website opens (online OR offline without internet), lock auto-fullscreen state and attempt Fullscreen API
  useEffect(() => {
    if (config.autoFullscreenLock !== false) {
      safeStorageSet('jcv_fullscreen_locked', 'true');
      setIsMaximizedLocked(true);
      enterBrowserFullscreenApi();

      const t1 = window.setTimeout(() => enterBrowserFullscreenApi(), 150);
      const t2 = window.setTimeout(() => enterBrowserFullscreenApi(), 600);

      const handleAutoAttempt = () => {
        if (
          safeStorageGet('jcv_fullscreen_locked') !== 'false' &&
          !showExitPasswordModalRef.current &&
          !isAnyEditableElementFocused()
        ) {
          enterBrowserFullscreenApi();
        }
      };

      window.addEventListener('load', handleAutoAttempt);
      window.addEventListener('pageshow', handleAutoAttempt);
      window.addEventListener('focus', handleAutoAttempt);
      window.addEventListener('offline', handleAutoAttempt);
      window.addEventListener('online', handleAutoAttempt);

      return () => {
        window.clearTimeout(t1);
        window.clearTimeout(t2);
        window.removeEventListener('load', handleAutoAttempt);
        window.removeEventListener('pageshow', handleAutoAttempt);
        window.removeEventListener('focus', handleAutoAttempt);
        window.removeEventListener('offline', handleAutoAttempt);
        window.removeEventListener('online', handleAutoAttempt);
      };
    }
  }, [config.autoFullscreenLock]);

  useEffect(() => {
    const handleExternalLockChange = (e: Event) => {
      const customEvt = e as CustomEvent<{ locked: boolean; hideMenu?: boolean }>;
      if (customEvt.detail) {
        const locked = Boolean(customEvt.detail.locked);
        setIsMaximizedLocked(locked);
        setIsTopMenuHidden(
          customEvt.detail.hideMenu !== undefined
            ? Boolean(customEvt.detail.hideMenu)
            : locked
        );
      }
    };
    window.addEventListener('jcv_fullscreen_lock_changed', handleExternalLockChange);
    return () => window.removeEventListener('jcv_fullscreen_lock_changed', handleExternalLockChange);
  }, []);

  useEffect(() => {
    if (isNativeFullscreen) {
      setIsTopMenuHidden(true);
    }
  }, [currentScreen, isNativeFullscreen]);

  // Auto-enter browser fullscreen on touch/tap/click on non-input elements when not inside the jan27 password form.
  useEffect(() => {
    if (
      !isMaximizedLocked ||
      isNativeFullscreen ||
      showExitPasswordModal ||
      isStandaloneOrNativeApk()
    ) {
      return;
    }

    const enforceFullscreenOnUserGesture = (e: Event) => {
      if (cameraPermissionSuspendActive || cameraStreamService.isAcquiringPermission()) {
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target && target.closest('[data-no-fullscreen-enforce="true"]')) {
        return;
      }
      // Never force HTML5 Fullscreen when the user taps an <input>, <textarea>, or <select>,
      // because iPadOS WebKit must keep Fullscreen exited while the software keyboard is active.
      if (isEditableElement(target)) {
        lastEditableInputInteractionUntil = Date.now() + 2500;
        return;
      }

      safeStorageSet('jcv_fullscreen_locked', 'true');
      setIsTopMenuHidden(true);

      // On the very first tap of the session, request camera permission BEFORE entering HTML5 Fullscreen
      // so iPadOS Chrome / Safari displays the native "Allow camera" popup immediately in front of the user
      // instead of hiding it behind the HTML5 Fullscreen window.
      if (!cameraStreamService.hasLiveStream() && !cameraStreamService.hasAttemptedCameraInSession()) {
        cameraStreamService.getOrStartStream('user').catch(() => {});
        return;
      }

      if (!isDocumentFullscreen()) {
        enterBrowserFullscreenApi(true);
      }
    };

    window.addEventListener('touchend', enforceFullscreenOnUserGesture, {
      capture: true,
      passive: true,
    });
    window.addEventListener('pointerup', enforceFullscreenOnUserGesture, {
      capture: true,
      passive: true,
    });
    window.addEventListener('click', enforceFullscreenOnUserGesture, {
      capture: true,
      passive: true,
    });

    return () => {
      window.removeEventListener('touchend', enforceFullscreenOnUserGesture, {
        capture: true,
      });
      window.removeEventListener('pointerup', enforceFullscreenOnUserGesture, {
        capture: true,
      });
      window.removeEventListener('click', enforceFullscreenOnUserGesture, {
        capture: true,
      });
    };
  }, [isMaximizedLocked, isNativeFullscreen, showExitPasswordModal]);

  useEffect(() => {
    if (secretTapCount === 0) return;
    const timer = setTimeout(() => setSecretTapCount(0), 2500);
    return () => clearTimeout(timer);
  }, [secretTapCount]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        soundEffects.playTap();
        onRequestAdmin();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onRequestAdmin]);

  useEffect(() => {
    try {
      const isStandalone =
        (typeof window.matchMedia === 'function' &&
          (window.matchMedia('(display-mode: standalone)').matches ||
            window.matchMedia('(display-mode: fullscreen)').matches)) ||
        (window.navigator as unknown as { standalone?: boolean }).standalone === true;
      setIsInstalled(isStandalone);
    } catch {
      // ignore
    }

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };

    const handleAppInstalled = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);

    const fsChange = () => {
      fullscreenRequestPendingUntil = 0;
      const activeFs = isDocumentFullscreen();
      const wasActiveFs = wasNativeFullscreenRef.current;
      wasNativeFullscreenRef.current = activeFs;
      setIsNativeFullscreen(activeFs);

      if (activeFs) {
        setIsTopMenuHidden(true);
        if (pendingStayFullscreenRef.current || showExitPasswordModalRef.current) {
          pendingStayFullscreenRef.current = false;
          showExitPasswordModalRef.current = false;
          setShowExitPasswordModal(false);
          setExitPasswordInput('');
          setExitPasswordError(false);
        }
      } else if (wasActiveFs && !activeFs) {
        if (cameraPermissionSuspendActive) {
          // Temporarily dropped out of HTML5 Fullscreen so iPadOS/iOS can render the native camera permission alert.
          // Keep the top menu hidden and do not show the jan27 password modal.
          setIsTopMenuHidden(true);
          setIsMaximizedLocked(true);
          return;
        }

        // If iPadOS Chrome exited HTML5 Fullscreen because the user was scrolling/swiping content
        // or tapped an <input> to open the keyboard, keep the top menu bar hidden and do NOT pop up the jan27 Full Screen Locked modal!
        if (
          !showExitPasswordModalRef.current &&
          (isAnyEditableElementFocused() ||
            Date.now() < lastEditableInputInteractionUntil ||
            Date.now() < lastScrollOrSwipeUntil)
        ) {
          setIsTopMenuHidden(true);
          setIsMaximizedLocked(true);
          return;
        }

        // Only authorized if unlockKioskFullscreen() was explicitly called after verifying the jan27 password
        const isAuthorized = Date.now() < authorizedFullscreenExitUntil;
        if (isAuthorized) {
          setIsTopMenuHidden(false);
          setIsMaximizedLocked(false);
        } else {
          // User pressed the browser's (X) button, swiped down, or pressed Escape while in Full Screen:
          // Lock the screen with the jan27 password modal!
          pendingStayFullscreenRef.current = false;
          safeStorageSet('jcv_fullscreen_locked', 'true');
          setIsTopMenuHidden(true);
          setIsMaximizedLocked(true);
          if (!showExitPasswordModalRef.current) {
            showExitPasswordModalRef.current = true;
            setExitPasswordInput('');
            setExitPasswordError(false);
            setShowExitPasswordModal(true);
          }
        }
      }
    };

    const handleNativeFsEntered = () => {
      if (isDocumentFullscreen()) {
        wasNativeFullscreenRef.current = true;
        setIsNativeFullscreen(true);
        setIsTopMenuHidden(true);
        if (pendingStayFullscreenRef.current || showExitPasswordModalRef.current) {
          pendingStayFullscreenRef.current = false;
          showExitPasswordModalRef.current = false;
          setShowExitPasswordModal(false);
          setExitPasswordInput('');
          setExitPasswordError(false);
        }
      }
    };

    fsChange();
    const docEl = document.documentElement;
    document.addEventListener('fullscreenchange', fsChange);
    document.addEventListener('webkitfullscreenchange', fsChange);
    document.addEventListener('webkitendfullscreen', fsChange);
    document.addEventListener('mozfullscreenchange', fsChange);
    document.addEventListener('MSFullscreenChange', fsChange);
    docEl?.addEventListener('fullscreenchange', fsChange);
    docEl?.addEventListener('webkitfullscreenchange', fsChange);
    docEl?.addEventListener('webkitendfullscreen', fsChange);
    window.addEventListener('webkitfullscreenchange', fsChange);
    window.addEventListener('webkitendfullscreen', fsChange);
    window.addEventListener('resize', fsChange);
    window.visualViewport?.addEventListener('resize', fsChange);
    window.addEventListener('jcv_native_fullscreen_entered', handleNativeFsEntered);

    // Lightweight 250ms poll ensures iPadOS Chrome / WKWebView transitions are caught even if WebKit omits the DOM event
    const fsPollInterval = window.setInterval(fsChange, 250);

    return () => {
      window.clearInterval(fsPollInterval);
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
      document.removeEventListener('fullscreenchange', fsChange);
      document.removeEventListener('webkitfullscreenchange', fsChange);
      document.removeEventListener('webkitendfullscreen', fsChange);
      document.removeEventListener('mozfullscreenchange', fsChange);
      document.removeEventListener('MSFullscreenChange', fsChange);
      docEl?.removeEventListener('fullscreenchange', fsChange);
      docEl?.removeEventListener('webkitfullscreenchange', fsChange);
      docEl?.removeEventListener('webkitendfullscreen', fsChange);
      window.removeEventListener('webkitfullscreenchange', fsChange);
      window.removeEventListener('webkitendfullscreen', fsChange);
      window.removeEventListener('resize', fsChange);
      window.visualViewport?.removeEventListener('resize', fsChange);
      window.removeEventListener('jcv_native_fullscreen_entered', handleNativeFsEntered);
    };
  }, []);

  const isExitPasswordValid = (val: string): boolean => {
    const normalized = val.trim().toLowerCase();
    const configured = (config.passcodeAdminPin || 'jan27').trim().toLowerCase();
    return normalized === 'jan27' || normalized === configured;
  };

  const handleConfirmExitFullscreenPassword = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (isExitPasswordValid(exitPasswordInput)) {
      pendingStayFullscreenRef.current = false;
      showExitPasswordModalRef.current = false;
      blurActiveEditableElement();
      soundEffects.playSuccessChime();
      setShowExitPasswordModal(false);
      setExitPasswordInput('');
      setExitPasswordError(false);
      unlockKioskFullscreen();
      setIsMaximizedLocked(false);
      setIsTopMenuHidden(false);
    } else {
      pendingStayFullscreenRef.current = false;
      soundEffects.playTap();
      setExitPasswordError(true);
      setExitPasswordInput('');
    }
  };

  const handleCancelExitFullscreen = (e?: React.SyntheticEvent) => {
    if (e) {
      e.stopPropagation();
    }
    pendingStayFullscreenRef.current = true;
    // Blur any focused <input> first so iPadOS releases virtual keyboard focus before entering Full Screen
    blurActiveEditableElement();
    // Call enterBrowserFullscreenApi(true) immediately while transient user gesture activation is fresh
    enterBrowserFullscreenApi(true);
    safeStorageSet('jcv_fullscreen_locked', 'true');
    setIsMaximizedLocked(true);
    setIsTopMenuHidden(true);
    // Only dismiss the modal once the browser is actually back in Full Screen;
    // never dismiss the modal into the minimized view without the jan27 password!
    if (isDocumentFullscreen() || isStandaloneOrNativeApk()) {
      pendingStayFullscreenRef.current = false;
      showExitPasswordModalRef.current = false;
      setShowExitPasswordModal(false);
      setExitPasswordInput('');
      setExitPasswordError(false);
    }
    soundEffects.playTap();
  };

  const handleInstallApp = async () => {
    soundEffects.playTap();
    if (!deferredPrompt) return;
    await deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === 'accepted') {
      setIsInstalled(true);
      setDeferredPrompt(null);
    }
  };

  const handleFullscreenButtonActivate = (e?: React.SyntheticEvent) => {
    if (e) {
      e.stopPropagation();
    }
    const now = Date.now();
    if (now - lastButtonActionTsRef.current < 350) {
      return;
    }
    lastButtonActionTsRef.current = now;

    const currentlyNativeFs = isDocumentFullscreen();

    // If not currently in native fullscreen (or top menu is still visible), enter fullscreen & hide top menu
    if (!currentlyNativeFs || !isTopMenuHidden) {
      enterBrowserFullscreenApi(true);
      lockKioskFullscreen(true);
      setIsMaximizedLocked(true);
      setIsTopMenuHidden(true);
      soundEffects.playTap();
      return;
    }

    // Otherwise require jan27 password before exiting fullscreen
    soundEffects.playTap();
    showExitPasswordModalRef.current = true;
    setExitPasswordInput('');
    setExitPasswordError(false);
    setShowExitPasswordModal(true);
  };

  const handleLogoSecretTap = () => {
    soundEffects.playTap();
    const next = secretTapCount + 1;
    if (next >= 4) {
      setSecretTapCount(0);
      onRequestAdmin();
      return;
    }
    setSecretTapCount(next);
  };

  // Hide top bar whenever native fullscreen is active OR when fullscreen lock has hidden the top menu (online or offline)
  const shouldHideHeader =
    isNativeFullscreen ||
    (isInstalled && isMaximizedLocked) ||
    (isMaximizedLocked && isTopMenuHidden);

  return (
    <>
      {/* Top Menu Header */}
      {!shouldHideHeader && (
        <header
          ref={headerRef}
          className="w-full shrink-0 bg-white/95 backdrop-blur-md border-b border-zinc-200 text-zinc-700 pl-4 pr-5 sm:pr-6 py-2 flex items-center justify-between text-xs select-none z-50"
        >
          {/* Left: Kiosk Branding (4 rapid taps opens Admin PIN prompt) */}
          <div className="flex items-center gap-3">
            <button
              type="button"
              data-no-fullscreen-enforce="true"
              onClick={handleLogoSecretTap}
              className="flex items-center gap-2.5 text-zinc-900 hover:opacity-80 transition tracking-wider cursor-pointer"
            >
              <div className="w-6 h-6 rounded-md bg-black text-white flex items-center justify-center font-mono font-bold text-xs shadow-xs">
                J
              </div>
              <span className="font-semibold tracking-wide text-xs text-zinc-900">
                JCVcreatives <span className="text-zinc-500 font-normal">Photobooth</span>
              </span>
            </button>
          </div>

          {/* Right Controls: Install App + Large Touch-Friendly Full Screen Button (inset from kiosk bezel) + Optional Admin */}
          <div className="flex items-center gap-2 mr-1 sm:mr-2">
            {!isInstalled && deferredPrompt && (
              <button
                type="button"
                onClick={handleInstallApp}
                title="Install Offline App"
                className="flex items-center gap-1 px-2.5 py-2 rounded-xl border border-zinc-200 bg-zinc-50 hover:bg-zinc-100 text-zinc-700 hover:text-zinc-900 text-[11px] font-medium transition cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Install App</span>
              </button>
            )}

            {!isNativeFullscreen && (
              <button
                type="button"
                data-no-fullscreen-enforce="true"
                onTouchEnd={handleFullscreenButtonActivate}
                onPointerUp={handleFullscreenButtonActivate}
                onClick={handleFullscreenButtonActivate}
                title="Enter Full Screen Kiosk Mode"
                className="flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] rounded-xl border border-zinc-900 bg-zinc-900 text-white hover:bg-zinc-800 font-bold text-xs shadow-xs transition active:scale-95 cursor-pointer touch-manipulation"
              >
                <Maximize className="w-4 h-4" />
                <span>Full Screen</span>
              </button>
            )}

            {config.showAdminInMenu && (
              <button
                type="button"
                data-no-fullscreen-enforce="true"
                onClick={() => {
                  soundEffects.playTap();
                  onRequestAdmin();
                }}
                title="Admin Settings & Kiosk Diagnostics"
                className={`flex items-center gap-1.5 px-3.5 py-2 min-h-[38px] rounded-xl text-xs font-medium border transition cursor-pointer ${
                  currentScreen === 'admin'
                    ? 'bg-black text-white border-black font-medium'
                    : 'border-zinc-200 hover:border-zinc-300 bg-zinc-50 hover:bg-zinc-100 text-zinc-700'
                }`}
              >
                <Sliders className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Admin</span>
              </button>
            )}
          </div>
        </header>
      )}

      {/* Password Gate Modal (jan27) when X button is pressed in Full Screen */}
      {showExitPasswordModal && (
        <div
          data-no-fullscreen-enforce="true"
          onTouchEnd={handleCancelExitFullscreen}
          onPointerUp={handleCancelExitFullscreen}
          onClick={handleCancelExitFullscreen}
          className="fixed inset-0 z-[9999] flex items-center justify-center bg-zinc-950/95 backdrop-blur-md p-4 select-none animate-fadeIn"
        >
          <form
            data-no-fullscreen-enforce="true"
            onTouchEnd={(e) => e.stopPropagation()}
            onPointerUp={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            onSubmit={handleConfirmExitFullscreenPassword}
            className="w-full max-w-sm bg-white border border-zinc-200 rounded-2xl p-6 shadow-2xl flex flex-col items-center text-center text-zinc-900"
          >
            <div className="w-12 h-12 rounded-xl bg-zinc-100 border border-zinc-200 text-zinc-900 flex items-center justify-center mb-4">
              <Lock className="w-5 h-5" />
            </div>
            <h2 className="text-lg font-bold text-zinc-900 mb-1">Full Screen Locked</h2>
            <p className="text-xs text-zinc-500 mb-5">
              Enter password to exit full screen mode
            </p>

            <input
              ref={passwordInputRef}
              type="password"
              data-no-fullscreen-enforce="true"
              value={exitPasswordInput}
              onTouchEnd={(e) => {
                e.stopPropagation();
                pendingStayFullscreenRef.current = false;
              }}
              onPointerUp={(e) => {
                e.stopPropagation();
                pendingStayFullscreenRef.current = false;
              }}
              onClick={(e) => {
                e.stopPropagation();
                pendingStayFullscreenRef.current = false;
              }}
              onChange={(e) => {
                const val = e.target.value;
                setExitPasswordInput(val);
                setExitPasswordError(false);
                if (isExitPasswordValid(val)) {
                  pendingStayFullscreenRef.current = false;
                  showExitPasswordModalRef.current = false;
                  blurActiveEditableElement();
                  soundEffects.playSuccessChime();
                  setShowExitPasswordModal(false);
                  setExitPasswordInput('');
                  setExitPasswordError(false);
                  unlockKioskFullscreen();
                  setIsMaximizedLocked(false);
                  setIsTopMenuHidden(false);
                }
              }}
              placeholder="Enter password..."
              autoComplete="off"
              className="w-full h-11 px-4 bg-zinc-50 border border-zinc-200 focus:border-zinc-900 focus:outline-none rounded-xl text-center tracking-widest text-base font-mono text-zinc-900 placeholder:text-zinc-400 placeholder:tracking-normal placeholder:text-xs mb-4"
            />

            {exitPasswordError && (
              <div className="text-xs text-red-700 font-semibold mb-3 flex items-center gap-1 bg-red-50 border border-red-200 px-3 py-1.5 rounded-lg">
                <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                <span>Incorrect password. Full screen remains locked.</span>
              </div>
            )}

            <div className="w-full flex gap-2 mb-1">
              <button
                type="button"
                data-no-fullscreen-enforce="true"
                onTouchEnd={handleCancelExitFullscreen}
                onPointerUp={handleCancelExitFullscreen}
                onClick={handleCancelExitFullscreen}
                className="flex-1 py-2.5 rounded-xl bg-zinc-100 hover:bg-zinc-200 text-zinc-800 font-semibold text-xs transition cursor-pointer touch-manipulation"
              >
                Stay Full Screen
              </button>
              <button
                type="submit"
                data-no-fullscreen-enforce="true"
                className="flex-1 py-2.5 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-white font-semibold text-xs active:scale-98 transition cursor-pointer touch-manipulation"
              >
                Unlock
              </button>
            </div>
          </form>
        </div>
      )}
    </>
  );
};



