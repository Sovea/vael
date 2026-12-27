import { BRAND } from "@vael/shared";
import { Camera, ImageUp, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import styles from "../styles/machines.module.css";
import ui from "../styles/ui.module.css";

const MAX_IMAGE_DECODE_DIM = 1600;
const VIDEO_SCAN_INTERVAL_MS = 180;

export function supportsLiveCameraQrScan(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (!window.isSecureContext) return false;
  return typeof navigator.mediaDevices?.getUserMedia === "function";
}

async function decodeQrFromImageData(imageData: ImageData): Promise<string | null> {
  const mod = await import("jsqr");
  const decode = mod.default;
  const hit = decode(imageData.data, imageData.width, imageData.height, {
    inversionAttempts: "attemptBoth",
  });
  return hit?.data?.trim() || null;
}

async function decodeQrFromFile(file: File): Promise<string | null> {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Could not read selected image."));
      el.src = objectUrl;
    });
    const naturalW = img.naturalWidth || img.width;
    const naturalH = img.naturalHeight || img.height;
    if (!naturalW || !naturalH) return null;

    const scale = Math.min(1, MAX_IMAGE_DECODE_DIM / Math.max(naturalW, naturalH));
    const width = Math.max(1, Math.round(naturalW * scale));
    const height = Math.max(1, Math.round(naturalH * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);
    return await decodeQrFromImageData(imageData);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function QrScannerPanel({
  onScanned,
  onClose,
  hint,
}: {
  onScanned: (rawText: string) => void;
  onClose: () => void;
  hint?: string;
}) {
  const canUseLiveCamera = supportsLiveCameraQrScan();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const onScannedRef = useRef(onScanned);
  onScannedRef.current = onScanned;

  const [cameraState, setCameraState] = useState<"starting" | "live" | "unavailable">(
    canUseLiveCamera ? "starting" : "unavailable",
  );
  const [scanError, setScanError] = useState<string | null>(null);
  const [decodingPhoto, setDecodingPhoto] = useState(false);

  useEffect(() => {
    if (!canUseLiveCamera) return;

    let cancelled = false;
    let stream: MediaStream | null = null;
    let timerId: number | null = null;
    let decodingFrame = false;

    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });

    const stopAll = () => {
      if (timerId !== null) {
        window.clearInterval(timerId);
        timerId = null;
      }
      if (stream) {
        for (const track of stream.getTracks()) {
          track.stop();
        }
        stream = null;
      }
    };

    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
        if (cancelled) {
          stopAll();
          return;
        }
        const video = videoRef.current;
        if (!video) {
          stopAll();
          return;
        }
        video.srcObject = stream;
        await video.play();
        if (cancelled) {
          stopAll();
          return;
        }
        setCameraState("live");
        setScanError(null);

        const mod = await import("jsqr");
        const decode = mod.default;
        if (cancelled) {
          stopAll();
          return;
        }

        timerId = window.setInterval(() => {
          if (cancelled || decodingFrame || !ctx) return;
          const v = videoRef.current;
          if (!v || v.readyState < 2 || v.videoWidth === 0 || v.videoHeight === 0) return;
          decodingFrame = true;
          try {
            const scale = Math.min(1, 960 / Math.max(v.videoWidth, v.videoHeight));
            const w = Math.max(1, Math.round(v.videoWidth * scale));
            const h = Math.max(1, Math.round(v.videoHeight * scale));
            if (canvas.width !== w || canvas.height !== h) {
              canvas.width = w;
              canvas.height = h;
            }
            ctx.drawImage(v, 0, 0, w, h);
            const frame = ctx.getImageData(0, 0, w, h);
            const hit = decode(frame.data, w, h, { inversionAttempts: "attemptBoth" });
            if (hit?.data?.trim()) {
              stopAll();
              onScannedRef.current(hit.data.trim());
            }
          } finally {
            decodingFrame = false;
          }
        }, VIDEO_SCAN_INTERVAL_MS);
      } catch (err) {
        if (cancelled) return;
        setCameraState("unavailable");
        const msg = err instanceof Error ? err.message : "Camera access was denied.";
        setScanError(`${msg} You can still take a photo or upload a QR screenshot below.`);
      }
    })();

    return () => {
      cancelled = true;
      stopAll();
    };
  }, [canUseLiveCamera]);

  async function handlePhotoSelected(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setDecodingPhoto(true);
    setScanError(null);
    try {
      const decoded = await decodeQrFromFile(file);
      if (!decoded) {
        setScanError(
          `No QR code found in that image. Try framing the terminal QR printed by '${BRAND.cli} node serve' closer and sharper.`,
        );
        return;
      }
      onScanned(decoded);
    } catch (err) {
      setScanError(err instanceof Error ? err.message : "Failed to decode QR image.");
    } finally {
      setDecodingPhoto(false);
    }
  }

  return (
    <div className={styles.qrPanel}>
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        style={{ display: "none" }}
        onChange={(e) => void handlePhotoSelected(e)}
      />

      {cameraState !== "unavailable" ? (
        <div className={styles.qrLiveWrap}>
          <div className={styles.qrViewfinder}>
            <video
              ref={videoRef}
              className={styles.qrVideo}
              muted
              playsInline
              aria-label="QR camera viewfinder"
            />
            <div className={styles.qrReticle} aria-hidden="true">
              <span className={`${styles.qrCorner} ${styles.qrCornerTl}`} />
              <span className={`${styles.qrCorner} ${styles.qrCornerTr}`} />
              <span className={`${styles.qrCorner} ${styles.qrCornerBl}`} />
              <span className={`${styles.qrCorner} ${styles.qrCornerBr}`} />
            </div>
            <div className={styles.qrViewfinderCaption}>
              <span>
                {cameraState === "starting"
                  ? "Starting rear camera…"
                  : (hint ?? `Point at the QR code printed by ${BRAND.cli} node serve`)}
              </span>
            </div>
          </div>

          <div className={styles.qrFooterRow}>
            <button
              type="button"
              className={ui.btn}
              disabled={decodingPhoto}
              onClick={() => fileInputRef.current?.click()}
            >
              <ImageUp size={13} />
              {decodingPhoto ? "Decoding…" : "Upload photo"}
            </button>
            <button type="button" className={`${ui.btn} ${ui.btnGhost}`} onClick={onClose}>
              <X size={13} />
              Close camera
            </button>
          </div>
        </div>
      ) : (
        <div className={styles.qrPhotoFallback}>
          <div className={styles.qrFallbackTitle}>Take a photo of the terminal QR</div>
          <p className={styles.fieldHint} style={{ margin: 0 }}>
            {canUseLiveCamera
              ? "Camera stream is unavailable. Capture a photo or upload a screenshot of the QR code to decode it locally."
              : "Live viewfinder requires HTTPS. Over local HTTP, capturing a photo with your phone camera decodes the QR directly in the browser."}
          </p>
          <div className={styles.qrFooterRow}>
            <button
              type="button"
              className={`${ui.btn} ${ui.btnPrimary}`}
              disabled={decodingPhoto}
              onClick={() => fileInputRef.current?.click()}
            >
              <Camera size={13} />
              {decodingPhoto ? "Decoding…" : "Take photo / Upload QR"}
            </button>
            <button type="button" className={`${ui.btn} ${ui.btnGhost}`} onClick={onClose}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {scanError && <div className={styles.errorCallout}>{scanError}</div>}
    </div>
  );
}
