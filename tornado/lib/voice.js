// 语音克隆 / TTS 合成（CosyVoice / Qwen-Audio-TTS / Seed Audio 1.5）+ 相关 LLM 辅助
import crypto from "node:crypto";
import { WebSocket } from "ws";
import { OPENAI_API_KEY, OPENAI_MODEL, ARK_API_KEY, ARK_API_URL, SEED_AUDIO_MODEL, openai } from "./config.js";
import { uploadToOss } from "./oss.js";

export function pcm16ToWav(pcmBuf, sampleRate = 24000, channels = 1, bitsPerSample = 16) {
  const dataSize = pcmBuf.length;
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * bitsPerSample / 8, 28);
  header.writeUInt16LE(channels * bitsPerSample / 8, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write("data", 36);
  header.writeUInt32LE(dataSize, 40);
  return Buffer.concat([header, pcmBuf]);
}

export async function cloneVoiceCosyVoice(audioUrl, charId) {
  const res = await fetch("https://dashscope.aliyuncs.com/api/v1/services/audio/tts/customization", {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "voice-enrollment",
      input: {
        action: "create_voice",
        target_model: "cosyvoice-v3.5-plus",
        prefix: `char${charId}`,
        url: audioUrl,
        language_hints: ["zh"],
        max_prompt_audio_length: 20.0,
        enable_preprocess: true
      }
    })
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`CosyVoice clone ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  const voiceId = data.output?.voice_id;
  if (!voiceId) throw new Error(`CosyVoice clone: no voice_id in response`);
  return voiceId;
}

export async function deleteVoiceCosyVoice(voiceId) {
  await fetch("https://dashscope.aliyuncs.com/api/v1/services/audio/tts/customization", {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "voice-enrollment", input: { action: "delete_voice", voice_id: voiceId } })
  });
}
// __APPEND__

export async function synthesizeSpeechCosyVoice(text, voiceId, lang = "zh", instruction = "", onChunk = null) {
  const taskId = crypto.randomUUID();
  const allChunks = [];
  let aliyunRequestId = null;

  await new Promise((resolve, reject) => {
    const ws = new WebSocket("wss://dashscope.aliyuncs.com/api-ws/v1/inference", {
      headers: { Authorization: `Bearer ${OPENAI_API_KEY}` }
    });
    let settled = false;
    const finish = (err) => {
      if (settled) return; settled = true; clearTimeout(timer);
      err ? reject(err) : resolve();
    };
    const timer = setTimeout(() => { ws.terminate(); finish(new Error("CosyVoice TTS timeout")); }, 60000);

    ws.on("open", () => {
      const parameters = { text_type: "PlainText", voice: voiceId, format: "pcm", sample_rate: 24000, volume: 50, rate: 1.0, pitch: 1.0 };
      if (instruction) parameters.instruction = instruction;
      if (lang !== "zh") parameters.language_hints = [lang];
      ws.send(JSON.stringify({
        header: { action: "run-task", task_id: taskId, streaming: "duplex" },
        payload: { task_group: "audio", task: "tts", function: "SpeechSynthesizer", model: "cosyvoice-v3.5-plus", parameters, input: {} }
      }));
    });

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        const chunk = Buffer.from(data);
        allChunks.push(chunk);
        if (onChunk) onChunk(chunk);
        return;
      }
      let msg; try { msg = JSON.parse(data.toString()); } catch { return; }
      aliyunRequestId ||= msg.header?.request_id || null;
      const event = msg.header?.event;
      if (event === "task-started") {
        ws.send(JSON.stringify({ header: { action: "continue-task", task_id: taskId, streaming: "duplex" }, payload: { input: { text } } }));
        ws.send(JSON.stringify({ header: { action: "finish-task", task_id: taskId, streaming: "duplex" }, payload: { input: {} } }));
      } else if (event === "task-finished") {
        ws.close(); finish(null);
      } else if (event === "task-failed") {
        finish(new Error(`CosyVoice TTS failed: ${msg.header?.error_message || JSON.stringify(msg)}`));
      }
    });
    ws.on("error", (err) => finish(err));
    ws.on("close", () => finish(null));
  });

  const pcm = Buffer.concat(allChunks);
  const wav = pcm16ToWav(pcm, 24000, 1, 16);
  const filename = `tts-${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${lang}.wav`;
  const url = await uploadToOss(wav, filename);
  return { url, durationMs: 0, aliyunRequestId };
}

export async function summarizePlot(msgs) {
  if (!msgs || msgs.length === 0) return "";
  const context = msgs.map((m) => `${m.role === "user" ? "用户" : "角色"}：${m.content.slice(0, 120)}`).join("\n");
  const res = await openai.chat.completions.create({
    model: OPENAI_MODEL,
    enable_thinking: false,
    max_tokens: 150,
    messages: [
      {
        role: "system",
        content: "你是剧情总结助手。根据对话记录，用100字以内总结当前两人之间发生的主要剧情、情感走向和关键事件，直接输出总结，不加任何前缀。"
      },
      { role: "user", content: context }
    ]
  });
  return (res.choices?.[0]?.message?.content || "").trim().slice(0, 150);
}

// Qwen-Audio-TTS 支持的标签白名单（仅这些会被模型识别，其余会被读成文字）
// 已剔除会明显拖慢语速/不适合聊天陪伴场景的标签：very slowly、tired、bored、very fast、deep and loud shouting、shouting、like dracula
const AUDIO_CONTROL_TAGS = ["sad", "amazed", "trembling", "angry", "excited", "sarcastic", "curious", "panicked", "mischievously", "empathetic", "reluctantly", "crying", "serious"];
const AUDIO_RICH_TAGS = ["gasp", "sighing", "clears throat", "giggles", "laughing", "cough", "snorts"];
const ALL_AUDIO_TAGS = new Set([...AUDIO_CONTROL_TAGS, ...AUDIO_RICH_TAGS]);
const CONTROL_TAG_SET = new Set(AUDIO_CONTROL_TAGS);

// instruction 硬过滤：剔除任何拖慢语速的措辞（会让合成语音变慢吞）
function sanitizeInstruction(s) {
  return (s || "").trim().slice(0, 50)
    .replace(/语速(偏|稍|较|很|非常)?(慢|缓慢|放慢|放缓)/g, "语速自然")
    .replace(/(偏|稍|较|很|非常)?(慢|缓慢)(吞吞)?(地|的)?/g, "")
    .replace(/放(慢|缓)(语速|节奏)?/g, "")
    // 禁止“上扬”类描述（尾音/语调/声调上扬等，易出现夹子音/做作感）
    .replace(/(尾音|语调|声调|句尾|语气)?(微微|略|稍|明显)?上扬(的|地)?/g, "")
    .replace(/[，,、]{2,}/g, "，")
    .replace(/^[，,、\s]+|[，,、\s]+$/g, "")
    .trim();
}

// Seed Audio 1.5 专用 instruction 过滤：在常规防拖慢基础上，额外剔除易触发
// 拉长停顿/频繁换气/凭空生成 BGM 或环境音效的词（环境音由独立 ambience 字段受控管理）
function sanitizeSeedAudioInstruction(s) {
  return sanitizeInstruction(s)
    .replace(/(轻缓|舒缓|悠缓|拉长停顿|长停顿|停顿明显|深呼吸|频繁换气|叹息声?|呼吸感)/g, "")
    .replace(/(背景音乐|配乐|BGM|环境音|白噪音|音效)/gi, "")
    .replace(/[，,、]{2,}/g, "，")
    .replace(/^[，,、\s]+|[，,、\s]+$/g, "")
    .slice(0, 36)
    .trim();
}

function sanitizeSeedAudioAmbience(s) {
  return (s || "").trim()
    .replace(/[“”"'\n\r]/g, "")
    .replace(/^(无|没有|留空|不需要|none|null)$/i, "")
    .slice(0, 24)
    .trim();
}

// 轻量启发式判断当前轮次是否在唱歌/哼唱（用于兜底，确保即便关闭 instruction 开关也能唱）
export function isSingingContext(userText = "", rawReply = "") {
  const combined = `${userText || ""}\n${rawReply || ""}`;
  return /唱(一?首|个?歌|段|句|给我听|一下|起来|完|一遍|两句|几句)|哼唱|清唱|轻轻哼|小声哼|轻唱|哼起|跟着节奏|曲调|旋律|歌词|啦啦啦|哼着/.test(combined);
}

// 提取“前半句说话 + 引号内唱词 + 后半句说话”三明治结构，用于唱歌模式兜底分段
function splitQuotedLyric(rawText = "") {
  const normalized = (rawText || "").replace(/\r?\n+/g, " ").replace(/\s{2,}/g, " ").trim();
  const m = normalized.match(/^(.*?)[“"「]([^”"」]{4,})[”"」](.*)$/);
  if (!m) return null;
  const before = m[1].replace(/[“”"「」]/g, "").trim();
  const lyric = m[2].replace(/[“”"「」]/g, "").trim();
  const after = m[3].replace(/[“”"「」]/g, "").trim();
  if (!lyric) return null;
  return { before, lyric, after };
}

// 标签文本校验：剔除白名单外标签；去标签后须与原文逐字一致（只插不改）；控制类≤1、富语言≤2
function sanitizeTaggedText(tagged, original) {
  tagged = (tagged || "").trim();
  if (!tagged) return original;
  tagged = tagged.replace(/\[([^\]]+)\]/g, (m, inner) => (ALL_AUDIO_TAGS.has(inner.trim()) ? `[${inner.trim()}]` : ""));
  const stripped = tagged.replace(/\[[^\]]+\]/g, "").replace(/\s+/g, "");
  if (stripped !== original.replace(/\s+/g, "")) return original;
  let controlKept = 0, richKept = 0;
  tagged = tagged.replace(/\[([^\]]+)\]/g, (m, inner) => {
    const tag = inner.trim();
    if (CONTROL_TAG_SET.has(tag)) return ++controlKept <= 1 ? `[${tag}]` : "";
    return ++richKept <= 2 ? `[${tag}]` : "";
  });
  return tagged.replace(/\s{2,}/g, " ").trim() || original;
}

// 合成前文本归一化：省略号/多个句末标点会让 TTS 拉长停顿，导致整体语速拖沓
// 把连续的 …/。。。/... 及重复标点收敛为单个，减少不必要的停顿
export function normalizeTtsText(text) {
  if (!text) return text;
  return text
    .replace(/[.．。]{2,}/g, "。")      // 中英文省略式句号 → 单个句号
    .replace(/[…⋯]+/g, "，")           // 省略号 → 短停顿逗号
    .replace(/[!！]{2,}/g, "！")
    .replace(/[?？]{2,}/g, "？")
    .replace(/[~～]{2,}/g, "～")
    .replace(/[,，]{2,}/g, "，")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// 给 Qwen-Audio-TTS 的待合成文本智能插入情感/富语言标签
// 结合角色回复内容、当前情绪、性格，由 LLM 在合适位置插标签，返回带标签文本
// 仅用于 qwen-audio 渠道；失败或无合适标签时返回原文
export async function injectAudioTags(text, { mood = "", personality = "" } = {}) {
  if (!text || !text.trim()) return text;
  try {
    const res = await openai.chat.completions.create({
      model: OPENAI_MODEL,
      enable_thinking: false,
      max_tokens: 500,
      messages: [
        {
          role: "system",
          content: [
            "你是语音合成标签编辑器。给定一段角色台词，在合适的位置插入情感/拟声标签，让语音更有表现力。",
            "",
            "两类标签：",
            `控制类（放在文本前，作用于其后所有文字直到下一个控制类标签，用于定情绪基调）：${AUDIO_CONTROL_TAGS.map((t) => `[${t}]`).join(" ")}`,
            `富语言类（在当前位置插入一段拟声，不影响前后情感）：${AUDIO_RICH_TAGS.map((t) => `[${t}]`).join(" ")}`,
            "",
            "规则：",
            "1. 只能使用上面列出的标签，一个字都不能改动标签内的英文，禁止发明新标签。",
            "2. 真实的人说一段话，情绪基调是稳定的，不会来回大起大落。所以控制类标签原则上只在开头放一个，定住整段的情绪基调，之后不再切换。参考：生气→[angry]、俏皮调侃→[mischievously]、兴奋→[excited]、温柔/亲昵/关切→[empathetic]、难过→[sad]、好奇→[curious]、惊讶→[amazed]、讽刺→[sarcastic]、委屈不情愿→[reluctantly]、认真→[serious]、害羞/温柔/亲昵→[empathetic]。语气平淡的日常对话可以不加，选不准就不加。",
            "3. 只有极少数情况——台词中途情绪发生明显反转（如先难过后突然开心）——才允许在中间再插一个控制类标签。整段控制类标签最多 2 个，绝大多数情况就 1 个或 0 个。",
            "4. 富语言标签（笑声/叹息/倒吸气等）是主要的点缀手段，在台词语义真的发生该动作的位置插入，让语音生动自然：确实在笑处加 [giggles]，感慨叹气处加 [sighing]，惊讶倒吸气处加 [gasp]，清嗓处加 [clears throat]。按语义需要插入，可比控制类标签更灵活，但不要凭空插与语义无关的拟声，同一种拟声不要连续重复。",
            "5. 不要改写、删减、增补台词原文的任何文字和标点，只插入标签。",
            "6. 直接输出插好标签的台词，不要解释、不要引号、不要代码块。"
          ].join("\n")
        },
        {
          role: "user",
          content: `当前情绪：${mood || "平静"}\n角色性格：${(personality || "").slice(0, 80)}\n台词：${text}`
        }
      ]
    });
    const tagged = (res.choices?.[0]?.message?.content || "").trim();
    if (!tagged) return text;
    return sanitizeTaggedText(tagged, text);
  } catch {
    return text;
  }
}

// 一次 LLM 调用同时产出「语速语调指令」与「带情感/拟声标签的台词」，两者基于同一情绪判断，
// 避免 instruction 与标签各判各的、情绪相反导致音色漂移。
// channel="seed-audio-1.5" 时走专用音频导演提示词：
// - 自动识别普通说话(speak) vs 唱歌/哼唱(sing)
// - 结合最近上文偶尔补充极轻环境音(ambience)，日常多数情况保持纯人声紧凑朗读
// - 唱歌时生成带轻柔伴奏曲调的完整 seedPrompt（区分说话段与唱段）
// 返回 { instruction, tagged, mode, ambience, seedPrompt }
export async function generateTtsStyle(
  text,
  { charName = "", personality = "", mood = "", wantInstruction = true, wantTags = true, channel = "", userText = "", rawReply = "", recentContext = "" } = {}
) {
  const result = { instruction: "", tagged: text, mode: "speak", ambience: "", seedPrompt: "" };
  if (!text || !text.trim()) return result;
  const isSeedAudio = channel === "seed-audio-1.5";
  const effectiveWantTags = isSeedAudio ? false : wantTags;
  const singHint = isSeedAudio && isSingingContext(userText, rawReply);
  if (!wantInstruction && !effectiveWantTags && !singHint) return result;
  try {
    const sys = isSeedAudio
      ? [
          "你是 Seed Audio 1.5 的语音导演。根据最近聊天上文、用户刚说的话、角色回复（含括号动作）及当前情绪，输出音频表演方案（严格 JSON，不要解释/代码块）：",
          "格式：{\"mode\":\"speak\"|\"sing\",\"instruction\":\"...\",\"ambience\":\"...\",\"seedPrompt\":\"...\"}",
          "",
          "字段规则：",
          "1) mode：【最关键规则】只要角色回复里包含哪怕 1 句唱出来的歌词或哼唱（即使前后夹着抱怨、撒娇、收尾等说话台词，例如“说话 + 引号内唱一句 + 说话”），mode 也必须填 \"sing\"，绝对不能填 \"speak\"！只有整段完全没有唱词（或明确拒绝唱歌）时，才填 \"speak\"。",
          "2) instruction（仅 mode=speak 时填，不超过30字）：只描述说话情绪与语气（如“语气轻松带点调侃，语速自然紧凑”），不含台词原文。【硬性禁令】绝不出现“慢/缓慢/偏慢/放慢/放缓/轻缓/舒缓/拉长/停顿/呼吸/叹息/上扬/尾音上扬”等拖慢节奏的词，也不写背景音乐或环境音。",
          "3) ambience（仅 mode=speak 时可选填，≤15字）：【克制使用，大多数日常对话请留空\"\"！】只有当聊天上文或角色动作中明确处于鲜明的具体环境（如下雨、海边、咖啡馆、夜晚街头、列车车厢、厨房做饭、篝火旁、风声、打字办公等），且加一点极轻环境音能明显增强沉浸感时，才填一句简短环境音（如“窗外微弱细雨声”“咖啡馆轻柔环境音”“远处轻柔海浪声”）；普通闲聊一律填 \"\"。",
          "4) seedPrompt（仅 mode=sing 时填，mode=speak 时留空\"\"）：写一段给 Seed Audio 1.5 的完整中文音频导演提示词：",
          "   - 必须使用 @Audio1 指定主唱音色；",
          "   - 必须分段明确区分说话和演唱：若有开头说话，写“先用自然口语说：‘……’”；随即写“柔和温暖的木吉他/轻钢琴伴奏响起，@Audio1 切入歌唱状态，用清晰、舒缓优美的抒情旋律真正唱出以下歌词（必须唱出曲调，绝不是朗读或念白）：‘……’”（仅当用户明确要求清唱时改为无伴奏清唱）；若有结尾说话，写“唱完后伴奏渐弱淡出，回到自然口语说：‘……’”；",
          "   - 引号内的台词与歌词必须严格保留待合成台词原文，不要擅自增删或改写词句。"
        ].join("\n")
      : [
          "你是语音合成风格助手。基于角色台词与当前情绪，先在心里确定一个统一的情绪基调，然后据此同时产出两部分，二者情绪必须一致，不得相互矛盾：",
          wantInstruction ? "1) instruction：一句不超过40字的朗读风格指令，只描述语速/语调/情感状态，不含任何台词原文或引号内容。【硬性禁令】绝不出现“慢/缓慢/偏慢/放慢/放缓”等拖慢语速的字眼，语速一律用“正常/自然/偏快”；也绝不出现“上扬/尾音上扬/语调上扬”等描述。开心俏皮兴奋生气着急偏快，其余自然。" : "",
          effectiveWantTags ? [
            "2) tagged：在台词原文中插入情感/拟声标签后的完整文本，一个字都不改台词，只插标签。",
            `控制类标签（放句首定情绪基调，整段最多1个，选不准可不加）：${AUDIO_CONTROL_TAGS.map((t) => `[${t}]`).join(" ")}`,
            `富语言标签（在真的发生该动作处点缀，如笑→[giggles]、叹息→[sighing]、倒吸气→[gasp]）：${AUDIO_RICH_TAGS.map((t) => `[${t}]`).join(" ")}`,
            "只能用上面列出的标签，禁止发明；控制类标签必须和 instruction 的情绪一致（如 instruction 说生气，就用 [angry]，不能用温柔类）。"
          ].join("\n") : "",
          "以严格 JSON 输出，不要解释、不要代码块，格式：{\"instruction\":\"...\",\"tagged\":\"...\"}"
        ].filter(Boolean).join("\n");
    const userContent = isSeedAudio
      ? [
          `角色名：${charName}`,
          `性格：${(personality || "").slice(0, 80)}`,
          `当前情绪：${mood || "平静"}`,
          recentContext ? `最近聊天上文：\n${recentContext.slice(0, 320)}` : "",
          userText ? `用户刚说：${userText.slice(0, 120)}` : "",
          rawReply ? `角色原始回复（含动作）：${rawReply.slice(0, 260)}` : "",
          `待合成台词原文：${text}`
        ].filter(Boolean).join("\n")
      : `角色名：${charName}\n性格：${(personality || "").slice(0, 100)}\n当前情绪：${mood || "平静"}\n台词：${text}`;
    const res = await openai.chat.completions.create({
      model: OPENAI_MODEL,
      enable_thinking: false,
      max_tokens: isSeedAudio ? 350 : 600,
      messages: [
        { role: "system", content: sys },
        { role: "user", content: userContent }
      ]
    });
    const raw = (res.choices?.[0]?.message?.content || "").trim();
    let parsed;
    try {
      const jsonStr = raw.replace(/^```(?:json)?/i, "").replace(/```$/,"").trim();
      parsed = JSON.parse(jsonStr);
    } catch { parsed = null; }
    if (!parsed) {
      if (singHint) result.mode = "sing";
      return result;
    }
    if (isSeedAudio) {
      let mode = parsed.mode === "sing" ? "sing" : "speak";
      const rawInstr = typeof parsed.instruction === "string" ? parsed.instruction : "";
      const hasQuotedLyric = Boolean(splitQuotedLyric(text));
      const looksRefusal = /不唱|不想唱|唱不了|不会唱|没法唱/.test(text) && !hasQuotedLyric;
      // 代码层硬兜底：防止导演自己在 instruction 里写到“唱歌/哼唱”却把 mode 误填成 speak，
      // 或唱歌语境下回复带引号唱词被漏判
      if (mode !== "sing" && !looksRefusal && (/唱歌|哼唱|清唱|演唱|唱出来/.test(rawInstr) || (singHint && hasQuotedLyric))) {
        mode = "sing";
      }
      result.mode = mode;
      if (result.mode === "speak") {
        if (wantInstruction && rawInstr) {
          result.instruction = sanitizeSeedAudioInstruction(rawInstr);
        }
        if (parsed.ambience) {
          result.ambience = sanitizeSeedAudioAmbience(parsed.ambience);
        }
      } else if (typeof parsed.seedPrompt === "string") {
        const sp = parsed.seedPrompt.trim().slice(0, 600);
        if (sp && sp.includes("@Audio1")) result.seedPrompt = sp;
      }
      return result;
    }
    if (wantInstruction) result.instruction = sanitizeInstruction(parsed.instruction || "");
    if (effectiveWantTags) result.tagged = sanitizeTaggedText(parsed.tagged || "", text);
    return result;
  } catch {
    if (singHint) result.mode = "sing";
    return result;
  }
}

export async function translateToJapanese(text) {
  const res = await openai.chat.completions.create({
    model: OPENAI_MODEL,
    enable_thinking: false,
    messages: [
      { role: "system", content: "你是翻译助手。将用户输入的中文翻译成自然流畅的日语，只输出日语译文，不要任何解释。" },
      { role: "user", content: text }
    ]
  });
  return (res.choices?.[0]?.message?.content || text).trim();
}

// ── Qwen-Audio-TTS（qwen-audio-3.0-tts）：声音复刻 + 非实时 HTTP 合成 ──────────
// 支持指令控制、情感/富语言标签，仅北京地域可用。flash 与 plus 仅模型名不同，逻辑一致
export const QWEN_AUDIO_TTS_FLASH = "qwen-audio-3.0-tts-flash";
export const QWEN_AUDIO_TTS_PLUS = "qwen-audio-3.0-tts-plus";

export async function cloneVoiceQwenAudio(audioUrl, charId, model = QWEN_AUDIO_TTS_FLASH) {
  // Qwen-Audio-TTS 复刻与 CosyVoice 同格式：model=voice-enrollment、action=create_voice、url、prefix，返回 output.voice_id
  // 音色通过 target_model 绑定具体模型，不能跨模型使用，故 flash/plus 各自复刻
  const res = await fetch("https://dashscope.aliyuncs.com/api/v1/services/audio/tts/customization", {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: "voice-enrollment",
      input: {
        action: "create_voice",
        target_model: model,
        prefix: `char${charId}`,
        url: audioUrl,
        language_hints: ["zh"],
        max_prompt_audio_length: 20.0,
        enable_preprocess: true
      }
    })
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`QwenAudio clone ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  const voiceId = data.output?.voice_id;
  if (!voiceId) throw new Error(`QwenAudio clone: no voice_id in response. ${JSON.stringify(data).slice(0, 200)}`);
  return voiceId;
}

export async function deleteVoiceQwenAudio(voiceId) {
  await fetch("https://dashscope.aliyuncs.com/api/v1/services/audio/tts/customization", {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "voice-enrollment", input: { action: "delete_voice", voice_id: voiceId } })
  });
}

export async function synthesizeSpeechQwenAudio(text, voiceId, lang = "zh", instruction = "", model = QWEN_AUDIO_TTS_FLASH) {
  const input = { text, voice: voiceId, format: "wav", sample_rate: 24000 };
  if (instruction) input.instruction = instruction;
  const res = await fetch("https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer", {
    method: "POST",
    headers: { Authorization: `Bearer ${OPENAI_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model, input })
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`QwenAudio TTS ${res.status}: ${body.slice(0, 300)}`);
  }
  const headerRequestId = res.headers.get("x-request-id") || res.headers.get("x-dashscope-request-id") || null;
  const filename = `tts-${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${lang}.wav`;
  const contentType = res.headers.get("content-type") || "";
  // 情形一：接口直接返回二进制音频
  if (contentType.startsWith("audio/") || contentType.includes("octet-stream")) {
    const buf = Buffer.from(await res.arrayBuffer());
    return { url: await uploadToOss(buf, filename, "audio/wav"), durationMs: 0, aliyunRequestId: headerRequestId };
  }
  // 情形二：返回 JSON —— 可能是音频 URL，也可能是 base64
  const data = await res.json();
  const aliyunRequestId = data.request_id || data.requestId || headerRequestId;
  const tempUrl = data.output?.audio?.url || data.output?.url || data.output?.choices?.[0]?.message?.content?.[0]?.audio?.url;
  const b64 = data.output?.audio?.data || data.output?.audio?.audio;
  if (tempUrl) {
    const dlRes = await fetch(tempUrl);
    if (!dlRes.ok) throw new Error(`QwenAudio TTS 音频下载失败: ${dlRes.status}`);
    const buf = Buffer.from(await dlRes.arrayBuffer());
    return { url: await uploadToOss(buf, filename, "audio/wav"), durationMs: 0, aliyunRequestId };
  }
  if (b64) {
    const buf = Buffer.from(b64, "base64");
    return { url: await uploadToOss(buf, filename, "audio/wav"), durationMs: 0, aliyunRequestId };
  }
  throw new Error(`QwenAudio TTS: no audio in response. ${JSON.stringify(data).slice(0, 200)}`);
}

// ── 字节 Seed Audio 1.5（火山方舟 doubao-seed-audio-1-5）：零样本参考音频 + 同步 HTTP 合成 ──
// 无需预注册音色槽位（0 槽位费），characters.voice_id 直接存参考音频的公网 OSS URL
export async function cloneVoiceSeedAudio(audioUrl) {
  if (!ARK_API_KEY) throw new Error("未配置 ARK_API_KEY，无法使用 Seed Audio 1.5");
  if (!audioUrl || !/^https?:\/\//i.test(audioUrl)) {
    throw new Error("Seed Audio 1.5 需要公网可访问的参考音频 URL");
  }
  return audioUrl;
}

export async function deleteVoiceSeedAudio() {
  // 零样本参考音频模式无需远端删除音色
}

export function buildSeedAudioPrompt(text, lang = "zh", instruction = "", opts = {}) {
  const mode = opts?.mode === "sing" ? "sing" : "speak";
  if (mode === "sing") {
    if (opts?.seedPrompt && opts.seedPrompt.includes("@Audio1")) {
      const sp = opts.seedPrompt.trim();
      return sp.indexOf("@Audio1") > 25 ? `全程使用 @Audio1 的同一音色表演：${sp}` : sp;
    }
    const langSing = lang === "ja" ? "用日语" : "";
    const parts = splitQuotedLyric(text);
    if (parts) {
      const segs = ["使用 @Audio1 的音色表演："];
      if (parts.before) segs.push(`先用自然口语说：“${parts.before}”；`);
      segs.push(`随即柔和温暖的木吉他或轻钢琴伴奏响起，由同一声音 @Audio1 切入歌唱状态，${langSing}用清晰优美的抒情曲调真正唱出以下歌词（必须唱出完整旋律，绝不是念白或朗读）：“${parts.lyric}”`);
      if (parts.after) segs.push(`；唱完后伴奏渐弱淡出，回到自然口语说：“${parts.after}”。`);
      else segs.push("。");
      return segs.join("");
    }
    const cleanSing = (text || "").replace(/\r?\n+/g, " ").replace(/[“”"]/g, "").replace(/\s{2,}/g, " ").trim();
    return `使用 @Audio1 的音色，搭配极轻柔温暖的钢琴或木吉他抒情曲调伴奏（音量轻柔衬托人声），${langSing}温柔真切地唱出以下内容（带优美流畅的旋律，真正唱出来而不是朗读）：\n“${cleanSing}”`;
  }

  // 合并换行，避免 Seed Audio 1.5 在换行处插入过长的戏剧性停顿；替换内部双引号防止破坏外层引号边界
  const cleanText = (text || "")
    .replace(/\r?\n+/g, " ")
    .replace(/[“”"]/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();

  const rawInstr = (instruction || "").trim();
  const isPhone = /电话音/.test(rawInstr);
  const styleInstr = sanitizeSeedAudioInstruction(rawInstr.replace(/带?电话音效果?[，,、\s]*/g, ""));
  const ambience = sanitizeSeedAudioAmbience(opts?.ambience || "");

  let scenePrefix;
  if (isPhone) {
    scenePrefix = ambience
      ? `人声通话独白，带真实手机听筒电话音质感，背景隐约带一点极轻的${ambience}（音量远低于人声），无背景音乐。`
      : "纯人声通话独白，带真实手机听筒电话音质感，无背景音乐，无环境杂音。";
  } else if (ambience) {
    scenePrefix = `人声独白为主，背景叠入极轻的${ambience}（音量远低于人声，不喧宾夺主，无额外配乐）。`;
  } else {
    scenePrefix = "纯人声独白，无背景音乐，无环境音。";
  }
  const langRule = lang === "ja"
    ? "用自然流利的日语严格逐字朗读以下台词"
    : "严格逐字朗读以下台词";
  const stylePart = styleInstr ? `，${styleInstr}` : "";

  return `${scenePrefix}使用 @Audio1 的音色，语速自然流畅、节奏紧凑连贯（贴合参考音频的自然语速，不要拖慢，句间停顿简短干脆，不要刻意拉长停顿或频繁换气）${stylePart}，${langRule}：\n“${cleanText}”`;
}

export async function synthesizeSpeechSeedAudio(text, voiceId, lang = "zh", instruction = "", opts = {}) {
  if (!ARK_API_KEY) throw new Error("未配置 ARK_API_KEY，无法调用 Seed Audio 1.5");
  if (!voiceId || !/^https?:\/\//i.test(voiceId)) {
    throw new Error("Seed Audio 1.5 参考音频 URL 无效，请重新上传角色音色");
  }
  const promptText = buildSeedAudioPrompt(text, lang, instruction, opts);
  const endpoint = `${ARK_API_URL.replace(/\/+$/, "")}/contents/generations`;
  const reqBody = JSON.stringify({
    model: SEED_AUDIO_MODEL,
    content: [
      { type: "text", text: promptText },
      { type: "audio_url", audio_url: { url: voiceId }, role: "reference_audio" }
    ]
  });
  const t0 = Date.now();
  let res;
  let errBody = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ARK_API_KEY}`,
        "Content-Type": "application/json"
      },
      body: reqBody,
      signal: AbortSignal.timeout(90000)
    });
    if (res.ok) break;
    errBody = await res.text().catch(() => "");
    // 火山偶发拉取外部 OSS 参考音频失败或 5xx 时，自动重试 1 次
    const retryable = res.status >= 500 || /could not be read or decoded|audio_url/i.test(errBody);
    if (attempt < 2 && retryable) {
      console.warn(`[tts][seed-audio-1.5] attempt ${attempt} failed (${res.status}), retrying in 1s...`);
      await new Promise((r) => setTimeout(r, 1000));
      continue;
    }
    throw new Error(`Seed Audio 1.5 ${res.status}: ${errBody.slice(0, 300)}`);
  }
  const data = await res.json();
  const requestId = data.id || null;
  const tempUrl = data.content?.audios?.[0]?.url;
  if (!tempUrl) {
    throw new Error(`Seed Audio 1.5: no audio url in response. ${JSON.stringify(data).slice(0, 200)}`);
  }
  const durationMs = Number(data.usage?.final_duration_ms || data.usage?.duration_ms || 0);
  const dlRes = await fetch(tempUrl, { signal: AbortSignal.timeout(30000) });
  if (!dlRes.ok) throw new Error(`Seed Audio 1.5 音频下载失败: ${dlRes.status}`);
  const buf = Buffer.from(await dlRes.arrayBuffer());
  const filename = `tts-${Date.now()}-${Math.random().toString(36).slice(2, 6)}-${lang}.wav`;
  const url = await uploadToOss(buf, filename, "audio/wav");
  console.log(`[tts][seed-audio-1.5] mode=${opts?.mode || "speak"} ambience="${opts?.ambience || ""}" elapsed=${Date.now() - t0}ms duration=${durationMs}ms id=${requestId || "无"}`);
  return { url, durationMs, aliyunRequestId: requestId };
}


