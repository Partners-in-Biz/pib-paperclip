# Studio ML models (PAR-10126 D5b)

Vendored model files for the contained ML runner (`src/ml/runner.ts`, built to `dist/ml/runner.mjs`). The build copies
the `.onnx` files, their licences and `SHA256SUMS` to `dist/ml/models/`; `scripts/bundle-size-guard.mjs` fails the build
when a copied model's SHA-256 differs from `SHA256SUMS`. Models are executable data for a native runtime: they are
vendored and pinned here, never fetched at run time.

| File | Model | Upstream | Licence |
|---|---|---|---|
| `yunet.onnx` (232,589 bytes) | YuNet face detector, `face_detection_yunet_2023mar.onnx`, input `input` [1,3,640,640] | github.com/opencv/opencv_zoo `models/face_detection_yunet/` (same bytes at huggingface.co/opencv/face_detection_yunet) | MIT, `yunet.LICENSE` |
| `selfie-segmentation.onnx` (462,352 bytes) | MediaPipe selfie segmentation (general, 256x256), `onnx/model.onnx`, input `pixel_values` [n,3,256,256] | huggingface.co/onnx-community/mediapipe_selfie_segmentation, revision `be49485c8e027524be38591817fc5cd31bd9d00e` | Apache-2.0, `selfie-segmentation.LICENSE` |

The ONNX Runtime licence (`onnxruntime.LICENSE`, MIT) and its third-party notices
(`onnxruntime.ThirdPartyNotices.txt`, from the `v1.31.1` tag of github.com/microsoft/onnxruntime) are copied beside the
pruned runtime in `dist/ml/node_modules/onnxruntime-node/` and `dist/ml/node_modules/onnxruntime-common/`.

## Not in the repo: MODNet for `local-fine` (PAR-15819)

MODNet (25,888,640 bytes, Apache-2.0, github.com/ZHKKKe/MODNet) is too big to vendor. It is pinned in
`src/ml/external-models.ts` (URL `huggingface.co/Xenova/modnet` revision `fa2fa546052fba4c08921230a26cc69a333fca12`,
`onnx/model.onnx`, SHA-256 `07c308cf0fc7e6e8b2065a12ed7fc07e1de8febb7dc7839d7b7f15dd66584df9`) and placed once per
host, as the worker's user:

    node <plugin>/dist/ml/fetch-model.mjs           # download, check size + SHA-256, rename into place
    node <plugin>/dist/ml/fetch-model.mjs --check   # exit 0 only when the file is there and matches

It lands in `PIB_STUDIO_MODELS_DIR`, else `<PAPERCLIP_HOME>/instances/<id>/data/studio-models/modnet.onnx`. That folder
must stay outside Studio's `studio-files` (`localRoot`): the daily sweep there deletes plain files older than a day
(`storage.ts` `sweepLocalCopies`), and the script and the worker both refuse a folder inside it. Until the file is in
place, `local-fine` shows as "not set up" and a request for it answers `not_configured`. The runner checks the hash
again on every job. Remove it with `rm` of that one file; nothing else refers to it.

Fine vs fast on the three PAR-15795 dogfood clips (hermes-vps-01, production containment line): on the busy clip fine
keeps both arms, the hands and the laptop where fast keeps only the arms; on hair both keep the face, fine with softer
hair edges; on a close-up of a hand fast keeps the whole hand and fine loses its back. Fine runs MODNet at 288 on the
long side (`FINE_LONG_SIDE` in `src/ml/matte.ts`), at most 30 fps: 57-59 s per video minute at 24 fps, 69 at 30 fps.
At 512 it kept the same subject at 155-205 s per video minute. Its timeout is 1200 s (fast: 600 s).

To change a model: replace the file, update `SHA256SUMS` (`sha256sum selfie-segmentation.onnx yunet.onnx > SHA256SUMS`),
this table and the licence, and say why in the PR.

## Not in the repo: U-2-Net-p for `matte-still` stickers (PAR-21344)

U-2-Net-p (`u2netp.onnx`, 4,574,861 bytes, Apache-2.0, github.com/xuebinqin/U-2-Net) cuts a general foreground object (not only a
person) out of one still picture for Studio stickers. Pinned in `src/ml/external-models.ts` (`U2NETP`: URL
`github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx`, SHA-256
`309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8`) and placed once per host like MODNet:

    node <plugin>/dist/ml/fetch-model.mjs u2netp           # download, check size + SHA-256, rename into place
    node <plugin>/dist/ml/fetch-model.mjs --check u2netp   # exit 0 only when the file is there and matches

Runner mode: `runner.mjs matte-still --model <u2netp.onnx> --in <picture> --out <file.png>` writes a PNG with a real alpha channel at the
source size (`src/ml/matte-still.ts`). The video `matte` path is unchanged.
