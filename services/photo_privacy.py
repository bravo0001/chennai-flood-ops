"""Lightweight Photo Privacy Scrubber for Proof Images.

Runs OpenCV Haar-cascade face detection and Gaussian blur when ``cv2`` is
available; safely falls back to a no-op if OpenCV is not installed so
lightweight Docker / Azure builds remain resilient.
"""
from __future__ import annotations

_FACE_CASCADE = None


def _get_face_cascade(cv2_mod):
    global _FACE_CASCADE
    if _FACE_CASCADE is not None:
        return _FACE_CASCADE
    try:
        xml_path = cv2_mod.data.haarcascades + "haarcascade_frontalface_default.xml"
        cascade = cv2_mod.CascadeClassifier(xml_path)
        if not cascade.empty():
            _FACE_CASCADE = cascade
            return _FACE_CASCADE
    except Exception:
        pass
    return None


def scrub_photo_privacy(image_bytes: bytes) -> bytes:
    """Blur any detected human faces in JPEG/PNG proof bytes; no-op if cv2 is unavailable."""
    if not image_bytes:
        return image_bytes
    try:
        import cv2  # type: ignore
        import numpy as np
    except ImportError:
        return image_bytes

    try:
        arr = np.frombuffer(image_bytes, dtype=np.uint8)
        img = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if img is None:
            return image_bytes

        cascade = _get_face_cascade(cv2)
        if cascade is not None:
            gray = cv2.cvtColor(img, cv2.COLOR_BGR2GRAY)
            faces = cascade.detectMultiScale(gray, scaleFactor=1.15, minNeighbors=4, minSize=(24, 24))
            for (x, y, w, h) in faces:
                roi = img[y : y + h, x : x + w]
                if roi.size > 0:
                    img[y : y + h, x : x + w] = cv2.GaussianBlur(roi, (31, 31), 18)

        ok, enc = cv2.imencode(".jpg", img, [int(cv2.IMWRITE_JPEG_QUALITY), 85])
        if ok:
            return bytes(enc.tobytes())
    except Exception:
        return image_bytes
    return image_bytes
