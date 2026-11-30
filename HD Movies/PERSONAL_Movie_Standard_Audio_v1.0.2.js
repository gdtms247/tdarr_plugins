function details() {
  return {
    id: 'PERSONAL_Movie_Standard_Audio',
    Stage: 'Pre-processing',
    Name: 'PERSONAL_Movie_Standard_Audio',
    Type: 'Audio',
    Operation: 'Transcode',
    Description: `
PERSONAL_Movie_Standard_Audio v1.0.2

Purpose:
- Standardize all movie audio into consistent playback-friendly format.

Plugin Logic:
1. Ensures stereo fallback exists:
   - If NO 2.0 track exists:
     Creates AAC stereo downmix from best surround source.

2. Standardizes surround audio:
   - 6/7/8ch -> AC3 5.1
   - 4/5ch -> AC3

3. Standardizes stereo/mono:
   - 2ch/1ch -> AAC if not already AAC

4. Preserves compliant streams:
   - Already compatible audio copied without re-encode.

5. English 6ch de-duplication:
   - Keeps ONLY the best English 6ch surround track.
   - Drops additional English 6ch tracks.
   - Selection priority:
       a) Higher bitrate
       b) AC3 codec
       c) Default disposition
       d) Earlier stream order

6. Maintains original container:
   - No mux/container changes.

7. Safe Skip:
   - If already compliant, stereo exists, and no duplicate English 6ch tracks exist -> skip.

Output Standard:
- AC3 for surround.
- AAC for stereo/mono.
- Guaranteed stereo fallback.
- At most ONE English 6ch surround track.

v1.0.2 Changes:
- FIX: Restores strict stereo/mono normalization.
- FIX: Opus and MP3 1ch/2ch tracks are no longer treated as compliant.
- FIX: Any non-AAC 1ch/2ch track is transcoded to AAC, matching the documented
  output standard and expected YouTube-rip behavior.

v1.0.1 Changes:
- NEW: Detects multiple English 6ch tracks.
- NEW: Keeps the best English 6ch track and drops the rest.
- NEW: Best-track selection prefers higher bitrate, then AC3, then default disposition.
- FIX: Forces a remux when duplicate English 6ch tracks must be removed.
`,
    Version: '1.0.2',
    Link: '',
    Tags: 'audio,movie,standardization,ac3,aac,stereo,surround',
  };
}

function norm(s) {
  return String(s || '').trim().toLowerCase();
}

function isEnglish(stream) {
  const lang = norm(stream?.tags?.language);

  return ['eng', 'en', 'english'].includes(lang);
}

function isDefaultDisposition(stream) {
  return Boolean(
    stream &&
    stream.disposition &&
    (stream.disposition.default === 1 || stream.disposition.default === true)
  );
}

function getBitrate(stream) {
  return Number(stream?.bit_rate || 0);
}

function chooseBestEnglish6ch(audioStreams) {
  const candidates = audioStreams.filter(
    (entry) => isEnglish(entry.stream) && Number(entry.stream.channels || 0) === 6
  );

  if (candidates.length <= 1) {
    return {
      bestAudioIndex: candidates.length === 1 ? candidates[0].audioIndex : null,
      duplicateCount: 0,
    };
  }

  const scored = [...candidates].sort((a, b) => {
    const aBitrate = getBitrate(a.stream);
    const bBitrate = getBitrate(b.stream);

    if (aBitrate !== bBitrate) {
      return bBitrate - aBitrate;
    }

    const aCodec = norm(a.stream.codec_name) === 'ac3' ? 1 : 0;
    const bCodec = norm(b.stream.codec_name) === 'ac3' ? 1 : 0;

    if (aCodec !== bCodec) {
      return bCodec - aCodec;
    }

    const aDefault = isDefaultDisposition(a.stream) ? 1 : 0;
    const bDefault = isDefaultDisposition(b.stream) ? 1 : 0;

    if (aDefault !== bDefault) {
      return bDefault - aDefault;
    }

    return a.audioIndex - b.audioIndex;
  });

  return {
    bestAudioIndex: scored[0].audioIndex,
    duplicateCount: candidates.length - 1,
  };
}

function plugin(file, librarySettings, inputs) {
  const response = {
    processFile: false,
    container: `.${file.container}`,
    handBrakeMode: false,
    FFmpegMode: true,
    reQueueAfter: false,
    infoLog: '',
  };

  if (file.fileMedium !== 'video') {
    response.infoLog += '☒ File is not video. Skipping.\n';
    return response;
  }

  const streams = file.ffProbeData?.streams || [];

  const audioStreams = [];
  let audioIndex = 0;

  streams.forEach((stream) => {
    if (norm(stream.codec_type) === 'audio') {
      audioStreams.push({
        stream,
        audioIndex,
      });

      audioIndex++;
    }
  });

  if (audioStreams.length === 0) {
    response.infoLog += '☒ No audio streams found.\n';
    return response;
  }

  let hasStereo = false;

  audioStreams.forEach((entry) => {
    const channels = Number(entry.stream.channels || 0);

    if (channels === 2) {
      hasStereo = true;
    }
  });

  const english6chSelection = chooseBestEnglish6ch(audioStreams);

  const hasDuplicateEnglish6ch = english6chSelection.duplicateCount > 0;

  if (hasDuplicateEnglish6ch) {
    response.infoLog +=
      `☒ Found ${english6chSelection.duplicateCount + 1} English 6ch tracks -> keeping audio index ${english6chSelection.bestAudioIndex} and dropping ${english6chSelection.duplicateCount} duplicate(s).\n`;
  }

  const keptAudio = audioStreams.filter((entry) => {
    const channels = Number(entry.stream.channels || 0);

    if (
      hasDuplicateEnglish6ch &&
      isEnglish(entry.stream) &&
      channels === 6 &&
      entry.audioIndex !== english6chSelection.bestAudioIndex
    ) {
      return false;
    }

    return true;
  });

  let bestSurroundIndex = null;
  let bestSurroundChannels = 0;

  keptAudio.forEach((entry) => {
    const channels = Number(entry.stream.channels || 0);

    if (channels > bestSurroundChannels) {
      bestSurroundChannels = channels;
      bestSurroundIndex = entry.audioIndex;
    }
  });

  let ffmpegMapCmd = '';
  let ffmpegAudioCmd = '';
  let convert = false;
  let outputAudioIdx = 0;

  keptAudio.forEach((entry) => {
    const stream = entry.stream;
    const codec = norm(stream.codec_name);
    const channels = Number(stream.channels || 0);

    ffmpegMapCmd += `-map 0:a:${entry.audioIndex} `;

    if (channels >= 6) {
      if (codec !== 'ac3') {
        ffmpegAudioCmd +=
          `-c:a:${outputAudioIdx} ac3 ` +
          `-ac:a:${outputAudioIdx} 6 ` +
          `-metadata:s:a:${outputAudioIdx} title="5.1" `;

        response.infoLog +=
          `☒ Audio ${entry.audioIndex}: ${channels}ch non-AC3 -> converting to AC3 5.1\n`;

        convert = true;
      } else {
        ffmpegAudioCmd += `-c:a:${outputAudioIdx} copy `;
      }
    } else if (channels >= 4) {
      if (codec !== 'ac3') {
        ffmpegAudioCmd += `-c:a:${outputAudioIdx} ac3 `;

        response.infoLog +=
          `☒ Audio ${entry.audioIndex}: ${channels}ch -> converting to AC3\n`;

        convert = true;
      } else {
        ffmpegAudioCmd += `-c:a:${outputAudioIdx} copy `;
      }
    } else if (channels <= 2) {
      if (codec !== 'aac') {
        ffmpegAudioCmd +=
          `-c:a:${outputAudioIdx} aac ` +
          `-ac:a:${outputAudioIdx} ${channels || 2} ` +
          `-metadata:s:a:${outputAudioIdx} title="${channels === 1 ? '1.0' : '2.0'}" `;

        response.infoLog +=
          `☒ Audio ${entry.audioIndex}: ${channels}ch ${codec || 'unknown'} -> converting to AAC\n`;

        convert = true;
      } else {
        ffmpegAudioCmd += `-c:a:${outputAudioIdx} copy `;
      }
    } else {
      ffmpegAudioCmd += `-c:a:${outputAudioIdx} copy `;
    }

    outputAudioIdx++;
  });

  if (!hasStereo && bestSurroundIndex !== null) {
    ffmpegMapCmd += `-map 0:a:${bestSurroundIndex} `;

    ffmpegAudioCmd +=
      `-c:a:${outputAudioIdx} aac ` +
      `-ac:a:${outputAudioIdx} 2 ` +
      `-metadata:s:a:${outputAudioIdx} title="2.0" `;

    response.infoLog +=
      '☒ No stereo track found -> creating AAC stereo fallback from surround source.\n';

    convert = true;
  }

  if (hasDuplicateEnglish6ch) {
    convert = true;
  }

  if (!convert) {
    response.infoLog +=
      '☑ Audio already meets movie standards. Skipping.\n';

    return response;
  }

  response.processFile = true;
  response.reQueueAfter = true;

  response.preset =
    `<io> ` +
    `-map 0:v? ` +
    `-map 0:s? ` +
    `${ffmpegMapCmd}` +
    `-c:v copy ` +
    `-c:s copy ` +
    `${ffmpegAudioCmd}` +
    `-map_metadata:g -1 ` +
    `-max_muxing_queue_size 9999`;

  response.infoLog += '✅ Movie audio standardization complete.\n';

  return response;
}

module.exports.details = details;
module.exports.plugin = plugin;
