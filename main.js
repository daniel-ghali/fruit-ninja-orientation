(function () {
  const localScripts = [
    'cdn.playabl.ai/Runtime-Script/playabl.js',
    '699ede2bef814956f201cd96.discover.playabl.ai/vendor/babylon.js',
    '699ede2bef814956f201cd96.discover.playabl.ai/vendor/babylon.gui.min.js',
    '699ede2bef814956f201cd96.discover.playabl.ai/vendor/babylonjs.loaders.min.js',
    '699ede2bef814956f201cd96.discover.playabl.ai/vendor/babylonjs.materials.min.js',
    '699ede2bef814956f201cd96.discover.playabl.ai/vendor/babylonjs.proceduralTextures.min.js',
    '699ede2bef814956f201cd96.discover.playabl.ai/vendor/HavokPhysics_umd.js',
  ];

  const remoteScripts = [
    'https://cdn.jsdelivr.net/npm/@mediapipe/hands/hands.js',
    'https://cdn.jsdelivr.net/npm/@mediapipe/camera_utils/camera_utils.js',
  ];

  const moduleScripts = [
    '699ede2bef814956f201cd96.discover.playabl.ai/assets/index-DPH1r0Xm.js',
  ];

  function loadScript(src, options = {}) {
    return new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = src;
      script.async = false;
      if (options.module) {
        script.type = 'module';
      }
      if (options.crossorigin) {
        script.crossOrigin = options.crossorigin;
      }
      script.onload = () => resolve(script);
      script.onerror = () => reject(new Error(`Failed to load script: ${src}`));
      document.head.appendChild(script);
    });
  }

  async function loadSequential(urls, options = {}) {
    for (const url of urls) {
      await loadScript(url, options);
    }
  }

  function patchHavokPhysicsFallback() {
    if (window.HavokPhysics && !window.HavokPhysics.__patched) {
      const originalHavok = window.HavokPhysics;
      function HavokPhysics(moduleArg = {}) {
        if (!moduleArg.locateFile) {
          moduleArg.locateFile = function (file) {
            if (file.includes('HavokPhysics.wasm')) {
              return 'https://cdn.jsdelivr.net/npm/@babylonjs/havok@1.3.12/lib/umd/' + file;
            }
            return file;
          };
        }
        return originalHavok(moduleArg);
      }
      HavokPhysics.__patched = true;
      window.HavokPhysics = HavokPhysics;
    }
  }

  function initErrorOverlay() {
    const overlay = document.getElementById('error-overlay');
    const showErrorOverlay = () => {
      if (overlay) overlay.style.display = 'flex';
    };
    window.addEventListener('error', showErrorOverlay);
    window.addEventListener('unhandledrejection', showErrorOverlay);
  }

  const CANVAS_SELECTOR = '#renderCanvas, canvas.render-canvas, canvas';
  const BUTTON_ID = 'handControlToggle';
  const STATUS_ID = 'handControlStatus';
  const VIDEO_ID = 'handVideoPreview';
  const POINTER_ID = 1;

  let canvasElement = null;
  let handCamera = null;
  let handDetector = null;
  let pointerDown = false;
  let handEnabled = false;
  let videoElement = null;
  let markerElement = null;
  let smoothX = null;
  let smoothY = null;
  let handVisible = false;
  let missedFrames = 0;
  const MAX_MISS_FRAMES = 6;
  const SMOOTH_FACTOR = 0.88;
  const FLIP_X = true;
  const DIRECT_JUMP_THRESHOLD = 40;

  function createHandControlUI() {
    if (document.getElementById(BUTTON_ID)) return;

    const button = document.createElement('button');
    button.id = BUTTON_ID;
    button.type = 'button';
    button.className = 'hand-control-button';
    button.textContent = 'Enable Hand Control';
    button.addEventListener('click', toggleHandControl);

    const status = document.createElement('div');
    status.id = STATUS_ID;
    status.className = 'hand-control-status';
    status.textContent = 'Hand control ready';

    videoElement = document.createElement('video');
    videoElement.id = VIDEO_ID;
    videoElement.autoplay = true;
    videoElement.muted = true;
    videoElement.playsInline = true;
    videoElement.className = 'hand-control-video';

    document.body.appendChild(button);
    document.body.appendChild(status);
    document.body.appendChild(videoElement);

    markerElement = document.createElement('div');
    markerElement.id = 'handPointIndicator';
    markerElement.className = 'hand-point-indicator';
    document.body.appendChild(markerElement);
  }

  async function waitForCanvas(timeoutMs = 12000) {
    const start = performance.now();
    return new Promise((resolve) => {
      const interval = setInterval(() => {
        const canvas = document.querySelector(CANVAS_SELECTOR);
        if (canvas) {
          clearInterval(interval);
          resolve(canvas);
          return;
        }
        if (performance.now() - start > timeoutMs) {
          clearInterval(interval);
          resolve(null);
        }
      }, 200);
    });
  }

  function updateStatus(message, active = false) {
    const status = document.getElementById(STATUS_ID);
    if (!status) return;
    status.textContent = message;
    status.classList.toggle('active', active);
  }

  function dispatchPointerEvent(type, clientX, clientY) {
    if (!canvasElement) return;
    const event = new PointerEvent(type, {
      bubbles: true,
      cancelable: true,
      composed: true,
      pointerId: POINTER_ID,
      pointerType: 'mouse',
      isPrimary: true,
      clientX,
      clientY,
      pageX: clientX,
      pageY: clientY,
      screenX: clientX,
      screenY: clientY,
      button: 0,
      buttons: pointerDown ? 1 : 0,
      width: 4,
      height: 4,
      pressure: type === 'pointerup' ? 0 : 0.5,
    });
    canvasElement.dispatchEvent(event);
    dispatchMouseEvent(type, clientX, clientY);
  }

  function dispatchMouseEvent(type, clientX, clientY) {
    if (!canvasElement) return;
    let eventType = '';
    if (type === 'pointerdown') eventType = 'mousedown';
    if (type === 'pointermove') eventType = 'mousemove';
    if (type === 'pointerup') eventType = 'mouseup';
    if (!eventType) return;

    const event = new MouseEvent(eventType, {
      bubbles: true,
      cancelable: true,
      clientX,
      clientY,
      pageX: clientX,
      pageY: clientY,
      screenX: clientX,
      screenY: clientY,
      button: 0,
      buttons: pointerDown ? 1 : 0,
    });
    canvasElement.dispatchEvent(event);
  }

  function sendPointerDown(clientX, clientY) {
    if (!pointerDown) {
      pointerDown = true;
      dispatchPointerEvent('pointerdown', clientX, clientY);
    }
  }

  function sendPointerMove(clientX, clientY) {
    if (!pointerDown) {
      sendPointerDown(clientX, clientY);
    }
    dispatchPointerEvent('pointermove', clientX, clientY);
  }

  function sendPointerUp() {
    if (!pointerDown) return;
    pointerDown = false;
    const rect = canvasElement.getBoundingClientRect();
    dispatchPointerEvent('pointerup', rect.left + rect.width / 2, rect.top + rect.height / 2);
  }

  function normalizeToCanvas(landmark) {
    const rect = canvasElement.getBoundingClientRect();
    const xRatio = FLIP_X ? 1 - landmark.x : landmark.x;
    return {
      clientX: rect.left + xRatio * rect.width,
      clientY: rect.top + landmark.y * rect.height,
    };
  }

  function showMarker() {
    if (!markerElement) return;
    markerElement.classList.add('visible');
  }

  function hideMarker() {
    if (!markerElement) return;
    markerElement.classList.remove('visible');
  }

  function updateMarker(clientX, clientY) {
    if (!markerElement) return;
    markerElement.style.left = `${clientX}px`;
    markerElement.style.top = `${clientY}px`;
  }

  function handleHandResults(results) {
    if (!canvasElement) return;
    if (!results.multiHandLandmarks || results.multiHandLandmarks.length === 0) {
      missedFrames += 1;
      if (missedFrames >= MAX_MISS_FRAMES) {
        handVisible = false;
        hideMarker();
        sendPointerUp();
        updateStatus('Searching for hand…', false);
      }
      return;
    }

    missedFrames = 0;
    handVisible = true;

    const landmarks = results.multiHandLandmarks[0];
    const indexFingerTip = landmarks[8];
    const { clientX, clientY } = normalizeToCanvas(indexFingerTip);

    if (smoothX === null || smoothY === null) {
      smoothX = clientX;
      smoothY = clientY;
    } else {
      const dx = clientX - smoothX;
      const dy = clientY - smoothY;
      const distance = Math.hypot(dx, dy);

      if (distance > DIRECT_JUMP_THRESHOLD) {
        smoothX = clientX;
        smoothY = clientY;
      } else {
        smoothX += dx * SMOOTH_FACTOR;
        smoothY += dy * SMOOTH_FACTOR;
      }
    }

    updateMarker(smoothX, smoothY);
    showMarker();
    sendPointerMove(smoothX, smoothY);
    updateStatus('Hand control active', true);
  }

  async function enableHandControl() {
    if (handEnabled) return;
    if (!window.Hands || !window.Camera) {
      updateStatus('Hand model not loaded', false);
      return;
    }
    handEnabled = true;
    const button = document.getElementById(BUTTON_ID);
    if (button) button.textContent = 'Disable Hand Control';

    if (!canvasElement) {
      canvasElement = await waitForCanvas();
      if (!canvasElement) {
        updateStatus('Canvas not available', false);
        return;
      }
    }

    try {
      if (!videoElement) videoElement = document.getElementById(VIDEO_ID);
      if (videoElement) {
        videoElement.style.display = 'none';
        videoElement.style.opacity = '0';
        videoElement.style.visibility = 'hidden';
        videoElement.style.transform = 'scaleX(-1)';
      }

      handDetector = new Hands({
        locateFile: (file) => `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`,
      });
      handDetector.setOptions({
        maxNumHands: 1,
        modelComplexity: 1,
        selfieMode: true,
        minDetectionConfidence: 0.55,
        minTrackingConfidence: 0.5,
      });
      handDetector.onResults(handleHandResults);

      handCamera = new Camera(videoElement, {
        onFrame: async () => {
          await handDetector.send({ image: videoElement });
        },
        width: 640,
        height: 480,
      });
      await handCamera.start();
      updateStatus('Point your hand at the camera', true);
    } catch (error) {
      console.error('Hand control failed', error);
      updateStatus('Camera access denied or unsupported', false);
      disableHandControl();
    }
  }

  function disableHandControl() {
    smoothX = null;
    smoothY = null;
    handVisible = false;
    missedFrames = 0;
    handEnabled = false;
    const button = document.getElementById(BUTTON_ID);
    if (button) button.textContent = 'Enable Hand Control';

    if (handCamera && typeof handCamera.stop === 'function') {
      try {
        handCamera.stop();
      } catch (error) {
        console.warn('Could not stop hand camera', error);
      }
    }
    handCamera = null;

    if (videoElement) {
      videoElement.style.display = 'none';
      videoElement.style.opacity = '0';
      videoElement.style.visibility = 'hidden';
      videoElement.style.transform = '';
    }
    if (videoElement && videoElement.srcObject) {
      const stream = videoElement.srcObject;
      if (stream.getTracks) {
        stream.getTracks().forEach((track) => track.stop());
      }
      videoElement.srcObject = null;
    }

    if (handDetector && typeof handDetector.close === 'function') {
      handDetector.close();
    }
    handDetector = null;

    hideMarker();
    sendPointerUp();
    updateStatus('Hand control disabled', false);
  }

  async function toggleHandControl() {
    if (handEnabled) {
      disableHandControl();
      return;
    }
    await enableHandControl();
  }

  async function start() {
    initErrorOverlay();
    await loadSequential(localScripts, { module: false });
    patchHavokPhysicsFallback();
    await loadSequential(remoteScripts, { module: false });
    createHandControlUI();
    await loadSequential(moduleScripts, { module: true, crossorigin: 'anonymous' });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
