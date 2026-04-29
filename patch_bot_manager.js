const fs = require('fs');

let code = fs.readFileSync('lib/bot-manager.ts', 'utf-8');

// 1. Add imports to the top without duplicating
if (!code.includes("import ffmpeg from 'fluent-ffmpeg';")) {
  code = code.replace(
    "import { Readable } from 'stream';",
    "import { Readable } from 'stream';\nimport ffmpeg from 'fluent-ffmpeg';\nimport { GoogleGenAI } from '@google/genai';\nimport { StreamType } from '@discordjs/voice';"
  );
}

// 2. Add properties to BotManager
if (!code.includes("public liveSessions: Map<string, any> = new Map();")) {
  code = code.replace(
    "private clients: Map<string, Client> = new Map();",
    "private clients: Map<string, Client> = new Map();\n  public liveSessions: Map<string, any> = new Map();\n  public activePlayerState: Map<string, boolean> = new Map(); // isBotSpeaking"
  );
}

// 3. Let's write the entire new VCC block to replace the old VCC block.
// The old block starts at: `if (interaction.commandName === 'vcc') {`
// And ends right before: `if (interaction.commandName === 'redeem') {`

const oldVccStartStr = "      if (interaction.commandName === 'vcc') {";
const oldVccEndStr = "      if (interaction.commandName === 'redeem') {";
const oldVccStartIndex = code.indexOf(oldVccStartStr);
const oldVccEndIndex = code.indexOf(oldVccEndStr);

if (oldVccStartIndex !== -1 && oldVccEndIndex !== -1) {
  const newVccBlock = `
      if (interaction.commandName === 'vcc') {
        const member = interaction.member as GuildMember;
        const voiceChannel = member?.voice?.channel;
        if (!voiceChannel) {
          await interaction.reply({ content: '❌ You must be in a voice channel first!', ephemeral: true });
          return;
        }

        await interaction.deferReply();

        try {
          const ghostConn = getVoiceConnection(serverId, botId);
          if (ghostConn && ghostConn.joinConfig.channelId !== voiceChannel.id) {
            ghostConn.destroy();
          } else if (ghostConn && ghostConn.state?.status !== 'ready') {
            ghostConn.destroy();
          }

          const connection = joinVoiceChannel({
            channelId: voiceChannel.id,
            guildId: serverId,
            group: botId,
            adapterCreator: voiceChannel.guild.voiceAdapterCreator as any,
            selfDeaf: false
          });

          let audioPlayer = (connection.state as any).subscription?.player;
          if (!audioPlayer) {
            audioPlayer = createAudioPlayer();
            audioPlayer.on('error', (err: any) => console.error('Audio Player Error:', err));
            connection.subscribe(audioPlayer);
          }

          const pConfig = db.prepare('SELECT * FROM bots WHERE id = ?').get(botId) as any;
          const isLiveModel = pConfig?.model?.includes('live-preview') || pConfig?.model === 'gemini-3-flash-live';
          
          await interaction.editReply({ content: \`✅ Joined **\${voiceChannel.name}** for Voice! (Model: \${pConfig?.model || 'default'})\` });

          const sessionKey = \`\${botId}_\${serverId}\`;
          let existingSession = (this as any).liveSessions.get(sessionKey);
          if (existingSession && isLiveModel) {
             existingSession.close();
             (this as any).liveSessions.delete(sessionKey);
          }
          (this as any).activePlayerState.set(sessionKey, false);

          const prism = require('prism-media');

          if (isLiveModel) {
            const apiKey = decrypt(pConfig.api_key);
            const ai = new GoogleGenAI({ apiKey });
            
            const liveModelName = pConfig.model === 'gemini-3-flash-live' 
               ? 'gemini-3.1-flash-live-preview' 
               : (pConfig.model || 'gemini-3.1-flash-live-preview');

            const session = await ai.live.connect({
              model: liveModelName,
              config: {
                // Must be AUDIO only as requested
                responseModalities: ['AUDIO'],
                systemInstruction: { parts: [{ text: pConfig.system_prompt || 'You are a helpful, conversational assistant in a Discord server. Be concise and natural.' }] },
                // as requested for 3.1
                generationConfig: {
                    speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Aoede' } } }
                }
              }
            });
            
            (this as any).liveSessions.set(sessionKey, session);

            // Handle Gemini -> Discord (playback)
            const handleGeminiMessage = (ev: any) => {
               const parts = ev?.serverContent?.modelTurn?.parts ?? [];
               let audioChunks: string[] = [];
               for (const part of parts) {
                  if (part.inlineData?.mimeType?.startsWith('audio/') && part.inlineData?.data) {
                      audioChunks.push(part.inlineData.data);
                  }
               }
               
               if (ev?.serverContent?.turnComplete && audioChunks.length > 0) {
                 const rawPcm = Buffer.concat(audioChunks.map((b64: string) => Buffer.from(b64, 'base64')));
                 const readable = new Readable({ read() {} });
                 readable.push(rawPcm);
                 readable.push(null);

                 const opusStream = ffmpeg(readable)
                   .inputFormat('s16le')
                   .inputOptions(['-ar 24000', '-ac 1'])
                   .outputFormat('opus')
                   .outputOptions(['-ar 48000', '-ac 2'])
                   .pipe();

                 const resource = createAudioResource(opusStream, { inputType: StreamType.OggOpus });
                 
                 // Required according to prompt constraints:
                 connection.subscribe(audioPlayer);
                 (this as any).activePlayerState.set(sessionKey, true);
                 audioPlayer.play(resource);
                 
                 audioPlayer.once('stateChange', (oldState: any, newState: any) => {
                     if (newState.status === 'idle') {
                         (this as any).activePlayerState.set(sessionKey, false);
                     }
                 });
               }
            };

            session.on('message', handleGeminiMessage);
            session.on('error', (e: any) => console.error('[Gemini Live] Error', e));
            session.on('close', () => {
                console.log('[Gemini Live] Session closed');
                (this as any).liveSessions.delete(sessionKey);
            });
            
            // Keepalive
            setInterval(() => {
                if ((this as any).liveSessions.has(sessionKey)) {
                   session.sendRealtimeInput({ clientContent: { turns: [ { parts: [{ text: ' ' }] } ], turnComplete: true } });
                }
            }, 20000);

            // Discord -> Gemini (VAD logic)
            // Listen to all speakers
            connection.receiver.speaking.on('start', (userId) => {
              const user = client.users.cache.get(userId);
              if (!user || user.bot) return;

              const subscription = connection.receiver.subscribe(userId);
              const opusDecoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
              
              subscription.pipe(opusDecoder);

              let silenceTimer: NodeJS.Timeout | null = null;
              let audioBuffer: Buffer[] = [];
              const SILENCE_THRESHOLD = 400;
              const SILENCE_DURATION = 1200;
              const INTERRUPT_THRESHOLD = 2500;

              function getRMS(pcm: Buffer): number {
                const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2);
                let sum = 0;
                for (const s of samples) sum += s * s;
                return Math.sqrt(sum / samples.length);
              }

              opusDecoder.on('data', (chunk: Buffer) => {
                const rms = getRMS(chunk);
                const isSpeaking = (this as any).activePlayerState.get(sessionKey);

                if (isSpeaking && rms > INTERRUPT_THRESHOLD) {
                  // BARGE-IN: stop bot, interrupt session
                  audioPlayer.stop(true);
                  (this as any).activePlayerState.set(sessionKey, false);
                  // session handles interruption by sending clientContent
                }

                if (rms > SILENCE_THRESHOLD) {
                  // User is speaking - buffer audio and resample 48k stereo -> 16k mono
                  const pcm48k = chunk;
                  const samples48 = new Int16Array(pcm48k.buffer, pcm48k.byteOffset, pcm48k.byteLength / 2);
                  const samples16 = [];
                  for (let i = 0; i < samples48.length; i += 6) {
                    const mono = (samples48[i] + samples48[i + 1]) >> 1;
                    samples16.push(mono);
                  }
                  const out = Buffer.alloc(samples16.length * 2);
                  samples16.forEach((s, i) => out.writeInt16LE(s, i * 2));
                  audioBuffer.push(out);

                  if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
                } else {
                  // User is quiet
                  if (!silenceTimer && audioBuffer.length > 0) {
                    silenceTimer = setTimeout(() => {
                      const finalBuffer = Buffer.concat(audioBuffer);
                      const base64chunk = finalBuffer.toString('base64');
                      if ((this as any).liveSessions.has(sessionKey)) {
                         session.sendRealtimeInput([{ mimeType: 'audio/pcm;rate=16000', data: base64chunk }]);
                      }
                      audioBuffer = [];
                      silenceTimer = null;
                    }, SILENCE_DURATION);
                  }
                }
              });
            });

          } else {
            // Old generic text/transcription logic if NOT live model
            const { EndBehaviorType } = require('@discordjs/voice');
            connection.receiver.speaking.on('start', (userId) => {
              const user = client.users.cache.get(userId);
              if (!user || user.bot) return;

              const subscription = connection.receiver.subscribe(userId, {
                end: { behavior: EndBehaviorType.AfterSilence, duration: 1000 },
              });
              const opusDecoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
              const pcmChunks: Buffer[] = [];
              opusDecoder.on('data', (chunk: Buffer) => pcmChunks.push(chunk));
              subscription.pipe(opusDecoder);
              subscription.on('end', async () => {
                const pcmBuffer = Buffer.concat(pcmChunks);
                if (pcmBuffer.length < 192000 * 0.8) return; 
                const txtChannel = interaction.channel;
                if (!txtChannel || !txtChannel.isTextBased()) return;
                try {
                  const channels = 2; const sampleRate = 48000;
                  const header = Buffer.alloc(44);
                  header.write('RIFF', 0); header.writeUInt32LE(36 + pcmBuffer.length, 4); header.write('WAVE', 8); header.write('fmt ', 12);
                  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(channels, 22); header.writeUInt32LE(sampleRate, 24);
                  header.writeUInt32LE(sampleRate * channels * 2, 28); header.writeUInt16LE(channels * 2, 32); header.writeUInt16LE(16, 34);
                  header.write('data', 36); header.writeUInt32LE(pcmBuffer.length, 40);
                  const wavBuffer = Buffer.concat([header, pcmBuffer]);
                  const base64Audio = wavBuffer.toString('base64');
                  const configRow = db.prepare('SELECT * FROM bots WHERE id = ?').get(botId) as any;
                  if (!configRow) return;
                  let transcript = "(Audio Input Received)";
                  if (configRow.tts_api_key) {
                     const dgKey = decrypt(configRow.tts_api_key);
                     if (dgKey.length > 5) {
                        const response = await fetch('https://api.deepgram.com/v1/listen?model=nova-2&smart_format=true', { method: 'POST', headers: { 'Authorization': \`Token \${dgKey}\`, 'Content-Type': 'audio/wav' }, body: wavBuffer }).catch(()=>null);
                        if (response && response.ok) {
                           const data = await response.json();
                           const extracted = data.results?.channels?.[0]?.alternatives?.[0]?.transcript;
                           if (extracted && extracted.trim().length > 0) transcript = extracted;
                        }
                     }
                  }
                  let sentMsg: any = null;
                  const mockMessage: any = {
                      author: user, content: transcript, channel: txtChannel, guild: interaction.guild, guildId: interaction.guildId,
                      mentions: { has: () => true }, reply: async (opt: any) => {
                         const cnt = typeof opt === 'string' ? opt : opt.content;
                         if (sentMsg) { return await sentMsg.edit(\`🎙️ **\${user.username}** (Voice):\\n\${cnt}\`); }
                         sentMsg = await (txtChannel as any).send(\`🎙️ **\${user.username}** (Voice):\\n\${cnt}\`);
                         return sentMsg;
                      }
                  };
                  mockMessage.base64Audio = base64Audio;
                  await (this as any).handleAIInteraction(client, mockMessage, botId);
                } catch(e) { console.error("Speech transcription error:", e); }
              });
            });
          }

        } catch (err: any) {
          console.error("Voice connect error:", err);
          await interaction.editReply({ content: \`❌ Could not join voice: \${err.message}\` }).catch(() => {});
        }
      }

`;

  code = code.substring(0, oldVccStartIndex) + newVccBlock + "\n" + code.substring(oldVccEndIndex);
}

// 4. Modifying handleAIInteraction to pass text to Live Session if applicable
// Inside handleAIInteraction, right before `const messagesWithSystem: ChatMessage[] = [`
const aiInteractIndex = code.indexOf('const messagesWithSystem: ChatMessage[] = [');

if (aiInteractIndex !== -1) {
    const routingHook = `
      // Route text to live session if active
      const sessionKey = \`\${botId}_\${serverId}\`;
      const activeSession = this.liveSessions?.get?.(sessionKey);
      if (activeSession) {
         try {
           activeSession.sendRealtimeInput([{ text: message.content }]);
         } catch(e) {
           console.error("Failed sending to active session", e);
         }
         return; // Let the voice channel handle the audio response
      }

`;
    code = code.substring(0, aiInteractIndex) + routingHook + code.substring(aiInteractIndex);
}

fs.writeFileSync('lib/bot-manager.ts', code);
console.log('Update Complete.');
