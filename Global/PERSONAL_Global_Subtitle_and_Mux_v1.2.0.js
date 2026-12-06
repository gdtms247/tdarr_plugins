// tdarrSkipTest
/**
 * PERSONAL_Global_Subtitle_and_Mux
 *
 * v1.2.0
 *
 * Fixes:
 * - Restores original library path detection for subtitle sidecars
 * - Prevents subtitles from being written to Tdarr workDir/cache
 * - Uses final renamed filename while writing sidecars beside library media
 *
 * Improvements retained from v1.0.1:
 * - Proper hvc1 detection
 * - Improved skip logic
 * - Safe/idempotent processing
 *
 * v1.2.0 improvements:
 * - Detect missing HEVC VPS/SPS/PPS configuration before MP4 muxing.
 * - Use existing extradata size for the known empty configuration case.
 * - Inspect current working file configuration when size is inconclusive.
 * - Conditionally rebuild HEVC extradata without re-encoding.
 * - Preserve hvc1 tagging and faststart; leave non-HEVC processing unchanged.
 * - Reject unreadable video metadata rather than silently skipping.
 */

const details = () => ({
  id: 'PERSONAL_Global_Subtitle_and_Mux',
  Stage: 'Post-processing',
  Name: 'PERSONAL_Global_Subtitle_and_Mux',
  Type: 'Video',
  Operation: 'Transcode',
  Description:
    'Extract English TEXT subtitles to SRT sidecars, strip all subtitle streams, remove data/attachments, and remux to MP4 with faststart and hvc1 tagging in a single pass, with conditional HEVC parameter-set repair.',
  Version: '1.2.0',
  Tags: 'subtitle,mp4,remux,faststart,hvc1,optimization',
});

const plugin = (file, librarySettings, inputs, otherArguments) => {
  const path = require('path');

  const response = {
    processFile: true,
    preset: '',
    container: '.mp4',
    handBrakeMode: false,
    FFmpegMode: true,
    reQueueAfter: false,
    infoLog: '',
  };

  const streams = file.ffProbeData?.streams || [];

  const subs = streams.filter((s) => s.codec_type === 'subtitle');

  const allowed = new Set([
    'subrip',
    'mov_text',
    'ass',
    'ssa',
    'webvtt',
  ]);

  const englishSubs = subs.filter((s) => {
    const lang = (s.tags?.language || '').toLowerCase();

    return [
      'eng',
      'en',
      'en-us',
      'en-gb',
    ].includes(lang);
  });

  // ------------------------------------------------------------
  // ORIGINAL LIBRARY PATH DISCOVERY
  // (borrowed from proven Subtitle_Extraction plugin)
  // ------------------------------------------------------------

  const toPathString = (v) => {
    if (!v) return '';

    if (typeof v === 'string') return v;

    if (typeof v === 'object') {
      if (typeof v.file === 'string') return v.file;
      if (typeof v._id === 'string') return v._id;

      if (
        v.sourceFile &&
        typeof v.sourceFile.file === 'string'
      ) {
        return v.sourceFile.file;
      }

      if (
        v.sourceFile &&
        typeof v.sourceFile._id === 'string'
      ) {
        return v.sourceFile._id;
      }
    }

    return '';
  };

  const candidates = [
    toPathString(otherArguments?.originalLibraryFile),
    toPathString(otherArguments?.originalFile),
    toPathString(otherArguments?.libraryFile),
    toPathString(otherArguments?.sourceFile),
    toPathString(otherArguments?.file),
    toPathString(file?._id),
  ].filter(Boolean);

  let libraryPath = '';

  if (
    librarySettings &&
    typeof librarySettings.folder === 'string'
  ) {
    libraryPath =
      candidates.find((p) =>
        p.startsWith(librarySettings.folder)
      ) || '';
  }

  if (!libraryPath) {
    libraryPath =
      candidates.find((p) => p.startsWith('/')) || '';
  }

  if (!libraryPath) {
    libraryPath =
      typeof file.file === 'string'
        ? file.file
        : '';
  }

  if (!libraryPath) {
    response.processFile = false;
    response.infoLog +=
      'Could not determine library path. Skipping to avoid writing subtitle to cache.\n';

    return response;
  }

  // Use ORIGINAL LIBRARY DIRECTORY
  const libraryDir = path.dirname(libraryPath);

  // Use CURRENT WORKING FILENAME
  // so subtitles match final renamed media file
  const workingPath =
    typeof file.file === 'string'
      ? file.file
      : libraryPath;

  const base = path.basename(
    workingPath,
    path.extname(workingPath)
  );

  const srtPath = path.join(
    libraryDir,
    `${base}.en.srt`
  );

  response.infoLog += `Library path: ${libraryPath}\n`;
  response.infoLog += `Subtitle output: ${srtPath}\n`;

  // ------------------------------------------------------------
  // VIDEO ANALYSIS
  // ------------------------------------------------------------

  const video = streams.find(
    (s) => s.codec_type === 'video'
  );

  const isHevc =
    video &&
    (video.codec_name || '').toLowerCase() === 'hevc';

  const currentTag =
    (video?.codec_tag_string || '').toLowerCase();

  const needsHevcTag =
    isHevc &&
    currentTag !== 'hvc1';

  if (!video) {
    throw new Error('Subtitle and Mux: no readable video stream; refusing to mux.');
  }

  // Inspect HEVCDecoderConfigurationRecord (hvcC) arrays, not just size.
  // A 23-byte hvcC record has no room for parameter-set arrays.
  let needsHevcRepair = false;
  if (isHevc) {
    const size = Number(video.extradata_size);
    if (Number.isFinite(size) && size <= 23 && size >= 0 && video.extradata_size != null) {
      needsHevcRepair = true;
      response.infoLog += `HEVC extradata: ${size} bytes; parameter-set repair required.\n`;
    } else {
      const { execFileSync } = require('child_process');
      let probe;
      try {
        probe = JSON.parse(execFileSync('ffprobe', [
          '-v', 'error', '-select_streams', String(video.index),
          '-show_entries', 'stream=extradata,extradata_size',
          '-show_data', '-of', 'json', workingPath,
        ], { encoding: 'utf8', timeout: 60000, maxBuffer: 4 * 1024 * 1024 }));
      } catch (err) {
        throw new Error(`Subtitle and Mux: HEVC configuration inspection failed: ${err.message}`);
      }
      const stream = probe.streams?.[0];
      if (!stream) throw new Error('Subtitle and Mux: HEVC stream missing from inspection.');
      const hex = (stream.extradata || '').split('\n').map(line => {
        const match = line.match(/^\s*[0-9a-f]+:\s+(.+?)\s{2,}/i);
        return match ? match[1].replace(/\s/g, '') : '';
      }).join('');
      const data = Buffer.from(hex, 'hex');
      const expected = Number(stream.extradata_size || 0);
      if (data.length !== expected) throw new Error('Subtitle and Mux: incomplete HEVC extradata inspection.');
      const found = new Set();
      if (data.length >= 23 && data[0] === 1) {
        let offset = 23;
        for (let i = 0; i < data[22]; i++) {
          if (offset + 3 > data.length) break;
          const type = data[offset++] & 63;
          const count = data.readUInt16BE(offset); offset += 2;
          for (let j = 0; j < count; j++) {
            if (offset + 2 > data.length) { offset = data.length; break; }
            const length = data.readUInt16BE(offset); offset += 2;
            if (length < 2 || offset + length > data.length) { offset = data.length; break; }
            if (((data[offset] >> 1) & 63) === type) found.add(type);
            offset += length;
          }
        }
      } else {
        // Annex B configuration: identify NAL types by start codes.
        for (let i = 0; i + 4 < data.length; i++) {
          if (data[i] === 0 && data[i+1] === 0 && data[i+2] === 1) {
            found.add((data[i+3] >> 1) & 63);
          }
        }
      }
      needsHevcRepair = ![32, 33, 34].every(type => found.has(type));
      response.infoLog += `HEVC extradata: ${data.length} bytes; VPS/SPS/PPS ${needsHevcRepair ? 'incomplete; repair required' : 'present; no repair needed'}.\n`;
    }
  }

  const hasSubs = subs.length > 0;

  const hasAttachments = streams.some(
    (s) => s.codec_type === 'attachment'
  );

  const hasData = streams.some(
    (s) => s.codec_type === 'data'
  );

  const alreadyMp4 =
    (file.container || '').toLowerCase() === 'mp4';

  // ------------------------------------------------------------
  // SKIP LOGIC
  // ------------------------------------------------------------

  if (
    alreadyMp4 &&
    !hasSubs &&
    !hasAttachments &&
    !hasData &&
    !needsHevcTag &&
    !needsHevcRepair
  ) {
    response.processFile = false;

    response.infoLog +=
      '☑ Already compliant MP4 (no subs/data/attachments + hvc1 correct). Skipping.\n';

    return response;
  }

  // ------------------------------------------------------------
  // SUBTITLE SELECTION
  // ------------------------------------------------------------

  const candidatesSubs = englishSubs.filter((s) =>
    allowed.has(
      (s.codec_name || '').toLowerCase()
    )
  );

  let selectedSub = null;

  if (candidatesSubs.length) {
    selectedSub = candidatesSubs.sort(
      (a, b) =>
        (a.index || 0) -
        (b.index || 0)
    )[0];
  }

  // ------------------------------------------------------------
  // BUILD FFMPEG COMMAND
  // ------------------------------------------------------------

  let cmd = '-y <io> ';

  if (selectedSub) {
    cmd +=
      `-map 0:${selectedSub.index} ` +
      `-c:s srt "${srtPath}" `;

    response.infoLog +=
      `Extracting subtitle ${selectedSub.index} → ${path.basename(
        srtPath
      )}\n`;
  } else {
    response.infoLog +=
      'No eligible English text subtitles found.\n';
  }

  cmd += `
-map 0
-map -0:s?
-map -0:d?
-map -0:t?
-dn
-c copy
`;

  if (needsHevcRepair) {
    cmd += '-bsf:v:0 hevc_mp4toannexb,extract_extradata ';
    response.infoLog += 'Applying HEVC parameter-set repair (stream copy).\n';
  }

  if (isHevc) {
    cmd += '-tag:v:0 hvc1 ';

    response.infoLog +=
      'Applying hvc1 tag fix for HEVC.\n';
  }

  cmd += `
-map_metadata 0
-map_metadata:s:a 0:s:a
-map_chapters -1
-movflags +faststart
`;

  response.preset = cmd;

  response.infoLog +=
    '✅ Combined subtitle extraction + MP4 mux complete.\n';

  return response;
};

module.exports.details = details;
module.exports.plugin = plugin;