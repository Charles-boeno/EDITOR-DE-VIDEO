const express = require("express");
const cors = require("cors");
const multer = require("multer");
const ffmpeg = require("fluent-ffmpeg");
const ffmpegPath = require("ffmpeg-static");
const fs = require("fs");
const path = require("path");

ffmpeg.setFfmpegPath(ffmpegPath);

const app = express();
const PORT = 3000;

/** Segundos que cada foto “vale” no tempo (antes do encaixe da transição). */
const SEGMENT_SEC = 2;
/** Duração do crossfade entre fotos — mais alto = passagem mais longa e suave. */
const TRANSITION_SEC = 0.75;
const FPS = 30;

/** Presets de tela (largura × altura). `9_16` = vertical p/ anúncios tipo Mercado Livre / Stories. */
const OUTPUT_FORMATS = {
  "9_16": { w: 1080, h: 1920, download: "video-9x16-mercadolivre.mp4" },
  "16_9": { w: 1920, h: 1080, download: "video-16x9-fullhd.mp4" },
  "16_9_hd": { w: 1280, h: 720, download: "video-16x9-hd720.mp4" },
  "1_1": { w: 1080, h: 1080, download: "video-1x1-quadrado.mp4" },
  "4_5": { w: 1080, h: 1350, download: "video-4x5-vertical-feed.mp4" },
};

/** Posições da legenda (grade 3×3). Margens em % do quadro. */
const POSITION_EXPR = {
  tl: { x: "w*0.03", y: "h*0.03" },
  tc: { x: "(w-text_w)/2", y: "h*0.03" },
  tr: { x: "w-text_w-(w*0.03)", y: "h*0.03" },
  ml: { x: "w*0.03", y: "(h-text_h)/2" },
  mc: { x: "(w-text_w)/2", y: "(h-text_h)/2" },
  mr: { x: "w-text_w-(w*0.03)", y: "(h-text_h)/2" },
  bl: { x: "w*0.03", y: "h-text_h-(h*0.03)" },
  bc: { x: "(w-text_w)/2", y: "h-text_h-(h*0.03)" },
  br: { x: "w-text_w-(w*0.03)", y: "h-text_h-(h*0.03)" },
};

function resolveFormat(key) {
  if (key && OUTPUT_FORMATS[key]) return OUTPUT_FORMATS[key];
  return OUTPUT_FORMATS["16_9"];
}

function getDefaultFontPath() {
  const candidates = [
    "C:\\Windows\\Fonts\\arial.ttf",
    "C:\\Windows\\Fonts\\segoeui.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
    "/System/Library/Fonts/Supplemental/Arial.ttf",
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return candidates[0];
}

function escapeFilterPath(p) {
  return p.replace(/\\/g, "/").replace(/:/g, "\\:").replace(/'/g, "'\\''");
}

function parseCaptions(body, n) {
  const empty = () => ({ text: "", position: "bc" });
  let list = [];
  try {
    if (body && body.captions) {
      const parsed = JSON.parse(body.captions);
      if (Array.isArray(parsed)) list = parsed;
    }
  } catch {
    list = [];
  }
  const out = [];
  for (let i = 0; i < n; i++) {
    const c = list[i] || {};
    const text = typeof c.text === "string" ? c.text : "";
    let pos = typeof c.position === "string" ? c.position : "bc";
    if (!POSITION_EXPR[pos]) pos = "bc";
    out.push({ text: text.trim(), position: pos });
  }
  return out;
}

function buildScaleFilter(w, h) {
  return `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}:(iw-ow)/2:(ih-oh)/2,setsar=1,fps=${FPS}`;
}

function buildDrawtextFilter(fontPath, textfilePath, positionKey, h) {
  const pos = POSITION_EXPR[positionKey] || POSITION_EXPR.bc;
  const fs = Math.max(20, Math.round(h / 26));
  const boxPad = Math.max(6, Math.round(h / 100));
  const fp = escapeFilterPath(fontPath);
  const tf = escapeFilterPath(textfilePath);
  return `drawtext=fontfile='${fp}':textfile='${tf}':fontsize=${fs}:fontcolor=white:borderw=2:bordercolor=black@0.55:shadowcolor=black@0.45:shadowx=2:shadowy=2:x=${pos.x}:y=${pos.y}:box=1:boxcolor=black@0.4:boxborderw=${boxPad}:line_spacing=8`;
}

/**
 * filter_complex: escala + legenda opcional por imagem + xfade.
 */
function buildFilterComplex(n, w, h, captions, captionFiles, fontPath) {
  const parts = [];

  for (let i = 0; i < n; i++) {
    const scale = buildScaleFilter(w, h);
    const cap = captions[i];
    const hasText = cap.text && cap.text.length > 0;
    if (!hasText) {
      parts.push(`[${i}:v]${scale}[s${i}]`);
    } else {
      const draw = buildDrawtextFilter(fontPath, captionFiles[i], cap.position, h);
      parts.push(`[${i}:v]${scale}[pre${i}];[pre${i}]${draw}[s${i}]`);
    }
  }

  if (n === 1) {
    return parts[0].replace(/\[s0\]$/, "[outv]");
  }

  let currentLen = SEGMENT_SEC;
  let prev = "[s0]";

  for (let i = 0; i < n - 1; i++) {
    const offset = currentLen - TRANSITION_SEC;
    const outName = i === n - 2 ? "outv" : `x${i}`;
    parts.push(
      `${prev}[s${i + 1}]xfade=transition=fade:duration=${TRANSITION_SEC}:offset=${offset.toFixed(3)}[${outName}]`
    );
    currentLen += SEGMENT_SEC - TRANSITION_SEC;
    prev = `[${outName}]`;
  }

  return parts.join(";");
}

function runSlideshow(files, videoPath, w, h, captions, onEnd, onError) {
  const n = files.length;
  const fontPath = getDefaultFontPath();
  const captionFiles = [];
  const base = `cap-${Date.now()}`;

  for (let i = 0; i < n; i++) {
    if (captions[i].text) {
      const tf = path.join(outputDir, `${base}-${i}.txt`);
      fs.writeFileSync(tf, captions[i].text.replace(/\r/g, ""), "utf8");
      captionFiles[i] = tf;
    } else {
      captionFiles[i] = null;
    }
  }

  const filterComplex = buildFilterComplex(n, w, h, captions, captionFiles, fontPath);

  const cleanupCaptionFiles = () => {
    captionFiles.forEach((f) => {
      if (f && fs.existsSync(f)) fs.unlinkSync(f);
    });
  };

  const cmd = ffmpeg();

  for (const file of files) {
    cmd.input(file.path).inputOptions(["-loop", "1", "-t", String(SEGMENT_SEC)]);
  }

  cmd
    .complexFilter(filterComplex)
    .outputOptions([
      "-map",
      "[outv]",
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libx264",
      "-movflags",
      "+faststart",
    ])
    .on("end", () => {
      cleanupCaptionFiles();
      onEnd();
    })
    .on("error", (err) => {
      cleanupCaptionFiles();
      onError(err);
    })
    .save(videoPath);
}

app.use(
  cors({
    exposedHeaders: ["X-Video-Filename", "X-Video-Format"],
  })
);
app.use(express.static(path.join(__dirname, "public")));

const uploadsDir = path.join(__dirname, "uploads");
const outputDir = path.join(__dirname, "output");

fs.mkdirSync(uploadsDir, { recursive: true });
fs.mkdirSync(outputDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadsDir),
  filename: (_req, file, cb) => {
    const unique = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    cb(null, `${unique}-${file.originalname}`);
  },
});

const upload = multer({ storage });

app.post("/upload", upload.array("images"), (req, res) => {
  const files = req.files || [];

  if (!files.length) {
    return res.status(400).json({ error: "Envie pelo menos uma imagem." });
  }

  const preset = resolveFormat(req.body && req.body.format);
  const { w, h, download } = preset;
  const captions = parseCaptions(req.body, files.length);

  const videoPath = path.join(outputDir, `video-${Date.now()}.mp4`);

  const cleanup = () => {
    if (fs.existsSync(videoPath)) fs.unlinkSync(videoPath);
    files.forEach((file) => fs.existsSync(file.path) && fs.unlinkSync(file.path));
  };

  runSlideshow(
    files,
    videoPath,
    w,
    h,
    captions,
    () => {
      res.setHeader("X-Video-Format", `${w}x${h}`);
      res.setHeader("X-Video-Filename", download);
      res.download(videoPath, download, () => {
        if (fs.existsSync(videoPath)) fs.unlinkSync(videoPath);
        files.forEach((file) => fs.existsSync(file.path) && fs.unlinkSync(file.path));
      });
    },
    (err) => {
      console.error("Erro FFmpeg:", err.message);
      cleanup();
      if (!res.headersSent) {
        res.status(500).json({ error: "Erro ao gerar o vídeo." });
      }
    }
  );
});

app.listen(PORT, () => {
  console.log(`Servidor rodando em http://localhost:${PORT}`);
});
