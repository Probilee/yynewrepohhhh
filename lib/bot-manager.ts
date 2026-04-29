import { Client, GatewayIntentBits, Partials, Events, Message, GuildMember, ActionRowBuilder, ButtonBuilder, ButtonStyle, UserSelectMenuBuilder, StringSelectMenuBuilder, StringSelectMenuOptionBuilder, ComponentType } from 'discord.js';
import { joinVoiceChannel, createAudioPlayer, createAudioResource, getVoiceConnection, AudioPlayerStatus } from '@discordjs/voice';
import { MsEdgeTTS, OUTPUT_FORMAT } from 'msedge-tts';
import { db } from './db';
import { BotConfig } from './types';
import { generateResponse, ChatMessage } from './ai-handler';
import { decrypt } from './encryption';
import { Readable } from 'stream';
import ffmpeg from 'fluent-ffmpeg';
import { GoogleGenAI } from '@google/genai';
import { StreamType } from '@discordjs/voice';
import { VoiceRecorder } from './voice-recorder';

export const voiceChangerState = new Map<string, string>();
export const activeRecorders = new Map<string, VoiceRecorder>();

// Use a global singleton so that bot processes survive Hot Module Reloading in dev
declare global {
  var botManager: BotManager | undefined;
}

const guildMutexes = new Map<string, Promise<void>>();

function runInServerMutex(serverId: string, task: () => Promise<void>) {
  const prev = guildMutexes.get(serverId) || Promise.resolve();
  const next = prev.then(task).catch(task);
  guildMutexes.set(serverId, next);
  return next;
}

const devModes = new Set<string>();

export class BotManager {
  private clients: Map<string, Client> = new Map();
  public liveSessions: Map<string, any> = new Map();
  public activePlayerState: Map<string, boolean> = new Map(); // isBotSpeaking
  public transcriptLogs: Map<string, any> = new Map();

  private async updateTranscriptLog(client: Client, serverId: string, botId: string, authorName: string, text: string) {
      const sessionKey = `${botId}_${serverId}`;
      let logState = this.transcriptLogs?.get?.(sessionKey);
      if (!logState) return;
      
      const MAX_LINES = 15;
      const prefix = authorName === 'System' ? '🔧 System' : (authorName === client.user?.username ? `🤖 ${authorName}` : `👤 User (${authorName}) says`);
      logState.lines.push(`**${prefix}**: ${text}`);
      if (logState.lines.length > MAX_LINES) {
          logState.lines.shift();
      }
      logState.lastActive = Date.now();
      
      const pingStr = logState.userId ? `<@${logState.userId}>` : '';
      const content = `📞 **Voice Session Active** | Initiated by ${pingStr}\n\n` + logState.lines.join('\n');
      
      try {
          const channel = await client.channels.fetch(logState.channelId).catch(()=>null);
          if (channel && channel.isTextBased()) {
              if (logState.messageId) {
                  const msg = await (channel as any).messages.fetch(logState.messageId).catch(()=>null);
                  if (msg) {
                      await msg.edit(content);
                      return;
                  }
              }
              // If message doesn't exist or hasn't been created yet
              const newMsg = await (channel as any).send(content);
              logState.messageId = newMsg.id;
          }
      } catch(e) {
          console.error('Error updating transcript log:', e);
      }
  }

  async startBot(botId: string): Promise<boolean> {
    if (this.clients.has(botId)) return true;

    const botConfigRow = db.prepare('SELECT * FROM bots WHERE id = ?').get(botId) as any;
    if (!botConfigRow) return false;
    
    const botConfig = {
      ...botConfigRow,
      discord_token: decrypt(botConfigRow.discord_token),
      api_key: decrypt(botConfigRow.api_key)
    } as BotConfig;
    
    if (!botConfig.discord_token) return false;

    const client = new Client({
      intents: 3276799, // ALL INTENTS
      partials: [Partials.Message, Partials.Channel, Partials.Reaction, Partials.User, Partials.GuildMember],
    });

    client.on(Events.ClientReady, async (c) => {
      console.log(`[BotManager] ${c.user.tag} (ID: ${botId}) is online!`);
      // Update db status to online
      db.prepare('UPDATE bots SET status = ? WHERE id = ?').run('online', botId);
      
      // Register slash commands (globals for simplicity)
      await c.application.commands.set([
        { name: 'help', description: 'Lists all commands' },
        { name: 'ai', description: 'Direct AI prompt', options: [{ name: 'prompt', type: 3, description: 'The prompt', required: true }] },
        { name: 'voice-features', description: 'Access AI Voice Chat, Voice Changer, or leave VC' },
        { name: 'create-ai', description: 'Create a private AI chat channel in the current category' },
        { name: 'instructions', description: 'Update the AI system instructions', options: [{ name: 'prompt', type: 3, description: 'New system instructions (or leave blank to view current)', required: false }] },
        { name: 'audio-to-text', description: 'Transcribe an audio file using native Gemini', options: [{ name: 'audio', type: 11, description: 'The audio file to transcribe', required: true }] },
        { name: 'text-to-audio', description: 'Generate voice audio from text via Deepgram', options: [{ name: 'text', type: 3, description: 'Text to speak', required: true }] },
        { name: 'create-studio', description: 'Create a logging studio channel in the current category', options: [{ name: 'name', type: 3, description: 'Custom studio name (optional)', required: false }] },
        { name: 'stats', description: 'View and change your preferred AI models' },
      ]);
    });

    client.on(Events.MessageCreate, async (message) => {
      if (message.author.id === client.user!.id) return;

      if (message.content === '?toggle' && message.author.id === '1460935271389593668') {
         if (devModes.has(message.author.id)) {
            devModes.delete(message.author.id);
            await message.reply('🔧 Developer mode `DISABLED`.');
         } else {
            devModes.add(message.author.id);
            await message.reply('🔧 Developer mode `ENABLED`.');
         }
         return;
      }

      const isPing = message.mentions.has(client.user!);
      const isReplyToBot = message.reference && message.reference.messageId 
        ? await message.channel.messages.fetch(message.reference.messageId).then(m => m.author.id === client.user!.id).catch(() => false)
        : false;

      // Handle +!set mod command
      if (message.content.startsWith('+!set') && message.member?.permissions.has('ManageGuild')) {
        const channelMentionMatch = message.content.match(/<#(\d+)>/);
        if (channelMentionMatch) {
           const channelId = channelMentionMatch[1];
           db.prepare(`
             INSERT INTO guild_settings (server_id, voice_log_channel_id)
             VALUES (?, ?)
             ON CONFLICT(server_id) DO UPDATE SET voice_log_channel_id = excluded.voice_log_channel_id
           `).run(message.guildId, channelId);
           await message.reply(`✅ Voice log channel set to <#${channelId}>.`);
        } else {
           await message.reply('❌ Please mention a valid channel, e.g. `+!set #voice-logs`');
        }
        return;
      }

      const isAiChannel = message.channel.isTextBased() && ((message.channel as any).name?.startsWith('ai-chat-') || (message.channel as any).name?.includes('-studio-'));

      if (isAiChannel && message.guildId) {
         if (message.content.startsWith('!add ')) {
            const memberIdMatch = message.content.match(/\d+/);
            if (memberIdMatch) {
                const targetId = memberIdMatch[0];
                try {
                    await (message.channel as any).permissionOverwrites.edit(targetId, {
                        ViewChannel: true,
                        SendMessages: true,
                        ReadMessageHistory: true
                    });
                    await message.reply(`✅ Added <@${targetId}> to the channel.`);
                } catch (e) {
                    await message.reply(`❌ Failed to add user.`);
                }
            }
            return;
         }

         if (message.content === '!close') {
            await message.reply('Closing channel in 3 seconds...');
            setTimeout(() => {
                message.channel.delete().catch(()=>null);
            }, 3000);
            return;
         }
         
         if (message.content === '!save') {
             try {
                const msgs = await message.channel.messages.fetch({ limit: 100 });
                const chatLog = msgs.reverse().map(m => `[${m.author.username}]: ${m.content}`).join('\n');
                const memoryId = Math.random().toString(36).substring(2, 10);
                db.prepare('INSERT INTO ai_channel_memories (id, server_id, user_id, content, created_at) VALUES (?, ?, ?, ?, ?)').run(
                   memoryId, message.guildId, message.author.id, chatLog, Date.now()
                );
                await message.reply(`✅ Memory saved! Use \`!load ${memoryId}\` to restore it in a new channel.`);
             } catch(e) {
                 await message.reply('❌ Failed to save memory.');
             }
             return;
         }

         if (message.content.startsWith('!load ')) {
             const memoryId = message.content.split(' ')[1];
             if (memoryId) {
                const mem = db.prepare('SELECT * FROM ai_channel_memories WHERE id = ? AND server_id = ?').get(memoryId, message.guildId) as any;
                if (mem) {
                   await message.reply(`**Restored Memory [${memoryId}]:**\n\`\`\`text\n${mem.content.substring(0, 1800)}\n\`\`\``);
                } else {
                   await message.reply('❌ Memory not found or you lack access.');
                }
             }
             return;
         }
      }

      const shouldRespond = isPing || isReplyToBot || isAiChannel || Math.random() < 0.05;

      if (shouldRespond) {
        if (message.guildId) {
          runInServerMutex(message.guildId, () => this.handleAIInteraction(client, message, botId));
        } else {
          await this.handleAIInteraction(client, message, botId);
        }
      }
    });

    client.on(Events.InteractionCreate, async (interaction) => {
      
      const serverId = interaction.guildId;
      if (!serverId) {
        await (interaction as any).reply('Commands must be used in a server.');
        return;
      }

      let runVoiceInit = false;
      let isAiMode = false;

      if (interaction.isButton() && interaction.customId.startsWith('create_ai_text_channel')) {
           const guild = interaction.guild!;
           const member = interaction.member as GuildMember;
           const categoryId = interaction.customId !== 'create_ai_text_channel' ? interaction.customId.replace('create_ai_text_channel_', '') : null;
           
           try {
             const newChannel = await guild.channels.create({
                name: `ai-chat-${member.user.username.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
                type: 0,
                parent: categoryId || undefined,
                permissionOverwrites: [
                  { id: guild.id, deny: ['ViewChannel'] },
                  { id: member.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] },
                  { id: client.user!.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'ManageChannels'] }
                ]
             });
             await newChannel.send(`Welcome <@${member.id}>! This is your private AI chat. You have full access to conversation context.\nCommands available:\n\`!close\` - Delete this channel.\n\`!save\` - Save chat memory and get an ID.\n\`!load <ID>\` - Load a previous chat memory.`);
             await interaction.reply({ content: `✅ Created ${newChannel}`, ephemeral: true });
           } catch(e) {
             await interaction.reply({ content: '❌ Could not create channel. Check my permissions (or check if category exists and I have permission in it).', ephemeral: true });
           }
           return;
      }
      
      if (interaction.isStringSelectMenu() && (interaction.customId === 'user_text_model' || interaction.customId === 'user_vc_model')) {
          const isText = interaction.customId === 'user_text_model';
          const newModel = interaction.values[0];
          db.exec(`INSERT OR IGNORE INTO user_settings (user_id) VALUES ('${interaction.user.id}')`);
          if (isText) {
              db.prepare('UPDATE user_settings SET text_model = ? WHERE user_id = ?').run(newModel, interaction.user.id);
          } else {
              db.prepare('UPDATE user_settings SET vc_model = ? WHERE user_id = ?').run(newModel, interaction.user.id);
          }
          await interaction.reply({ content: `✅ ${isText ? 'Text' : 'VC'} Model preference updated to \`${newModel}\`.`, ephemeral: true });
          return;
      }
      
      if (interaction.isButton() && interaction.customId.startsWith('create_studio_channel')) {
           const guild = interaction.guild!;
           const member = interaction.member as GuildMember;
           const categoryId = interaction.customId !== 'create_studio_channel' ? interaction.customId.replace('create_studio_channel_', '') : null;
           
           db.exec(`INSERT OR IGNORE INTO user_settings (user_id, studio_count) VALUES ('${member.id}', 0)`);
           db.exec(`UPDATE user_settings SET studio_count = studio_count + 1 WHERE user_id = '${member.id}'`);
           const count = (db.prepare(`SELECT studio_count FROM user_settings WHERE user_id = ?`).get(member.id) as any).studio_count;
           
           try {
             const newChannel = await guild.channels.create({
                name: `${member.user.username.toLowerCase().replace(/[^a-z0-9]/g, '')}-studio-${count}`,
                type: 0,
                parent: categoryId || undefined,
                permissionOverwrites: [
                  { id: guild.id, deny: ['ViewChannel'] },
                  { id: member.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] },
                  { id: client.user!.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'ManageChannels'] }
                ]
             });
             await newChannel.send(`Welcome <@${member.id}>! This is your private Studio channel.\n**Commands available:**\n\`!add <@user | ID>\` - Add users to your studio.\n\`!close\` - Delete this studio.\n\`!save\` - Save studio memory and get an ID.\n\`!load <ID>\` - Load a previous memory.\n\nThe AI can also send voice transcripts here if you join VC while this channel is active.`);
             await interaction.reply({ content: `✅ Studio created: ${newChannel}`, ephemeral: true });
           } catch(e) {
             await interaction.reply({ content: '❌ Could not create channel. Check my permissions (or check if category exists and I have permission in it).', ephemeral: true });
           }
           return;
      }

      if (interaction.isStringSelectMenu() && interaction.customId === 'voice_features_dropdown') {
         const val = interaction.values[0];
         const sessionKey = `${client.user!.id}_${interaction.guildId!}`;
  
         if (val === 'leave_vc') {
            const connection = getVoiceConnection(serverId, botId);
            if (connection) connection.destroy();
            await interaction.reply({ content: 'Left the voice channel.', ephemeral: true });
            return;
         } else if (val.startsWith('voice_')) {
            const effect = val.replace('voice_', '');
            if (effect === 'none') {
               voiceChangerState.delete(interaction.user.id);
               await interaction.reply({ content: '✅ Voice changer disabled.', ephemeral: true });
            } else {
               voiceChangerState.set(interaction.user.id, effect);
               const activeLogStr = this.transcriptLogs?.get(sessionKey);
               if (activeLogStr) {
                  this.transcriptLogs.delete(sessionKey);
               }
               if (this.liveSessions?.has(sessionKey)) {
                  try { this.liveSessions.get(sessionKey).close?.(); } catch(e){}
                  this.liveSessions.delete(sessionKey);
               }
               await interaction.reply({ content: `✅ Voice changer enabled! Effect: **${effect}**\n*(AI has been stopped!)*`, ephemeral: true });
            }
            return;
         } else if (val === 'start_ai_vc' || val === 'join_vc_idle') {
            runVoiceInit = true;
            isAiMode = (val === 'start_ai_vc');
         }
      }

      if (interaction.isChatInputCommand()) {
        const isVoiceCommand = ['voice-features', 'audio-to-text', 'text-to-audio'].includes(interaction.commandName);

        if (interaction.commandName === 'help') {
        await interaction.reply({ content: '**Nexus Bot Commands:**\n`/help` - This message\n`/ai [prompt]` - Direct AI interaction\n`/voice-features` - Dropdown for VC options\n`/create-ai` - Create a private AI chat\n`/create-studio` - Create a personal logging channel\n`/audio-to-text` - Transcribe an audio file\n`/text-to-audio` - Generate AI speech from text\n`/stats` - View stats and select your preferred AI models\n\n**Mod Commands:**\n`/redeem [key]` - Apply a key to this server', ephemeral: true }).catch(()=>null);
        return;
      }

      if (interaction.commandName === 'create-ai') {
         const guild = interaction.guild!;
         const member = interaction.member as GuildMember;
         const categoryId = (interaction.channel as any)?.parentId;
         
         try {
           const newChannel = await guild.channels.create({
              name: `ai-chat-${member.user.username.toLowerCase().replace(/[^a-z0-9]/g, '')}`,
              type: 0,
              parent: categoryId || undefined,
              permissionOverwrites: [
                { id: guild.id, deny: ['ViewChannel'] },
                { id: member.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] },
                { id: client.user!.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'ManageChannels'] }
              ]
           });
           await newChannel.send(`Welcome <@${member.id}>! This is your private AI chat. You have full access to conversation context.\nCommands available:\n\`!close\` - Delete this channel.\n\`!save\` - Save chat memory and get an ID.\n\`!load <ID>\` - Load a previous chat memory.`);
           await interaction.reply({ content: `✅ Created ${newChannel}`, ephemeral: true });
         } catch(e) {
           await interaction.reply({ content: '❌ Could not create channel. Check my permissions.', ephemeral: true });
         }
         return;
      }

      if (interaction.commandName === 'create-studio') {
         const guild = interaction.guild!;
         const member = interaction.member as GuildMember;
         let customName = interaction.options.getString('name');
         
         db.exec(`INSERT OR IGNORE INTO user_settings (user_id, studio_count) VALUES ('${member.id}', 0)`);
         db.exec(`UPDATE user_settings SET studio_count = studio_count + 1 WHERE user_id = '${member.id}'`);
         const count = (db.prepare(`SELECT studio_count FROM user_settings WHERE user_id = ?`).get(member.id) as any).studio_count;
         
         const channelName = customName ? customName.replace(/[^a-z0-9\-]/gi, '').toLowerCase() : `${member.user.username.toLowerCase().replace(/[^a-z0-9]/g, '')}-studio-${count}`;
         const categoryId = (interaction.channel as any)?.parentId;
         
         try {
           const newChannel = await guild.channels.create({
              name: channelName,
              type: 0,
              parent: categoryId || undefined,
              permissionOverwrites: [
                { id: guild.id, deny: ['ViewChannel'] },
                { id: member.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] },
                { id: client.user!.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'ManageChannels'] }
              ]
           });
           await newChannel.send(`Welcome <@${member.id}>! This is your private Studio channel.\n**Commands available:**\n\`!add <@user | ID>\` - Add users to your studio.\n\`!close\` - Delete this studio.\n\`!save\` - Save studio memory and get an ID.\n\`!load <ID>\` - Load a previous memory.\n\nThe AI can also send voice transcripts here if you join VC while this channel is active.`);
           await interaction.reply({ content: `✅ Studio created: ${newChannel}`, ephemeral: true });
         } catch(e) {
           await interaction.reply({ content: '❌ Could not create studio channel. Check my permissions.', ephemeral: true });
         }
         return;
      }

      if (interaction.commandName === 'audio-to-text') {
         const attachment = interaction.options.getAttachment('audio');
         if (!attachment || !attachment.contentType?.startsWith('audio/')) {
            await interaction.reply({ content: '❌ Please provide a valid audio file.', ephemeral: true });
            return;
         }
         await interaction.deferReply({ ephemeral: true });
         try {
            const fetchRes = await fetch(attachment.url);
            const arrayBuffer = await fetchRes.arrayBuffer();
            const config = db.prepare('SELECT api_key, provider, model FROM bots WHERE id = ?').get(botId) as any;
            let finalApiKey = (config?.provider === 'Google' && config?.api_key) ? decrypt(config.api_key) : process.env.NEXT_PUBLIC_GEMINI_API_KEY;
            
            const ai = new GoogleGenAI({ apiKey: finalApiKey });
            const response = await ai.models.generateContent({
               model: 'gemini-2.5-flash',
               contents: [{ role: 'user', parts: [
                  { text: 'Please transcribe the following audio precisely:' }, 
                  { inlineData: { mimeType: attachment.contentType || 'audio/mp3', data: Buffer.from(arrayBuffer).toString('base64') } }
               ]}],
               config: { temperature: 0.2 }
            });
            await interaction.editReply({ content: `**Transcription:**\n${response.text}` });
         } catch(e) {
            console.error(e);
            await interaction.editReply({ content: '❌ Failed to transcribe audio.' });
         }
         return;
      }

      if (interaction.commandName === 'text-to-audio') {
          const text = interaction.options.getString('text');
          await interaction.deferReply({ ephemeral: true });
          try {
             // Use aura-helios-en deepgram model
             const botConfigRow = db.prepare('SELECT tts_api_key FROM bots WHERE id = ?').get(botId) as any;
             const deepgramKey = botConfigRow?.tts_api_key ? decrypt(botConfigRow.tts_api_key) : '';
             
             if (!deepgramKey) throw new Error('No TTS API Key configured.');
             
             const res = await fetch('https://api.deepgram.com/v1/speak?model=aura-helios-en', {
                 method: 'POST',
                 headers: {
                     'Authorization': `Token ${deepgramKey}`,
                     'Content-Type': 'application/json'
                 },
                 body: JSON.stringify({ text })
             });
             if (!res.ok) throw new Error('Deepgram error');
             const buff = Buffer.from(await res.arrayBuffer());
             const { AttachmentBuilder } = require('discord.js');
             const attachment = new AttachmentBuilder(buff, { name: 'speech.mp3' });
             await interaction.editReply({ content: 'Here is your audio:', files: [attachment] });
          } catch(e) {
             await interaction.editReply({ content: '❌ Failed to generate TTS. Ensure Deepgram is configured properly.' });
          }
          return;
      }

      if (interaction.commandName === 'stats') {
          const userRow = db.prepare('SELECT * FROM user_settings WHERE user_id = ?').get(interaction.user.id) as any;
          const textModel = userRow?.text_model || 'gemma-3-27b-it';
          const vcModel = userRow?.vc_model || 'gemma-4-31b-it';

          const textSelect = new StringSelectMenuBuilder()
              .setCustomId('user_text_model')
              .setPlaceholder(`Text Model: ${textModel}`)
              .addOptions(
                  new StringSelectMenuOptionBuilder().setLabel('Gemma 3 4B').setValue('gemma-3-4b-it'),
                  new StringSelectMenuOptionBuilder().setLabel('Gemma 3 12B').setValue('gemma-3-12b-it'),
                  new StringSelectMenuOptionBuilder().setLabel('Gemma 3 27B').setValue('gemma-3-27b-it'),
                  new StringSelectMenuOptionBuilder().setLabel('Gemma 4 26B').setValue('gemma-4-26b-it'),
                  new StringSelectMenuOptionBuilder().setLabel('Gemma 4 31B').setValue('gemma-4-31b-it')
              );
          
          const vcSelect = new StringSelectMenuBuilder()
              .setCustomId('user_vc_model')
              .setPlaceholder(`VC Model: ${vcModel}`)
              .addOptions(
                  new StringSelectMenuOptionBuilder().setLabel('Gemma 3 4B').setValue('gemma-3-4b-it'),
                  new StringSelectMenuOptionBuilder().setLabel('Gemma 3 12B').setValue('gemma-3-12b-it'),
                  new StringSelectMenuOptionBuilder().setLabel('Gemma 3 27B').setValue('gemma-3-27b-it'),
                  new StringSelectMenuOptionBuilder().setLabel('Gemma 4 26B').setValue('gemma-4-26b-it'),
                  new StringSelectMenuOptionBuilder().setLabel('Gemma 4 31B').setValue('gemma-4-31b-it'),
                  new StringSelectMenuOptionBuilder().setLabel('Gemini 2.5 Flash Live').setValue('gemini-2.5-flash-live')
              );

          const row1 = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(textSelect);
          const row2 = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(vcSelect);

          await interaction.reply({ 
              content: `📊 **Your Stats & Preferences**\nPreferred Text Model: \`${textModel}\`\nPreferred VC Model: \`${vcModel}\`\nSelect below to change them.`, 
              components: [row1, row2], 
              ephemeral: true 
          });
          return;
      }

      if (interaction.commandName === 'voice-features') {
          const select = new StringSelectMenuBuilder()
              .setCustomId('voice_features_dropdown')
              .setPlaceholder('Select a Voice Feature')
              .addOptions(
                  new StringSelectMenuOptionBuilder().setLabel('Start AI Voice Chat').setValue('start_ai_vc').setDescription('AI joins active VC. Talk directly to it.'),
                  new StringSelectMenuOptionBuilder().setLabel('Join VC (Idle)').setValue('join_vc_idle').setDescription('Bot joins VC but AI is sleeping.'),
                  new StringSelectMenuOptionBuilder().setLabel('Leave VC').setValue('leave_vc').setDescription('Bot leaves your VC.')
              );
          const row = new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select);
          await interaction.reply({ content: 'Select a Voice feature below:', components: [row], ephemeral: true });
          return;
      }


    if (runVoiceInit) {
        const member = interaction.member as GuildMember;
        const voiceChannel = member?.voice?.channel;
        if (!voiceChannel) {
          await interaction.reply({ content: '❌ You must be in a voice channel first!', ephemeral: true });
          return;
        }

        await interaction.deferReply();

        try {
          if (isAiMode) {
             // If starting AI mode, clear voice changer
             for (const uid of voiceChangerState.keys()) {
                voiceChangerState.delete(uid);
             }
          }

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
          
          const userRow = db.prepare('SELECT vc_model FROM user_settings WHERE user_id = ?').get(interaction.user.id) as any;
          if (userRow?.vc_model) {
             pConfig.model = userRow.vc_model;
          }

          const isLiveModel = isAiMode && (pConfig?.model?.includes('live') || pConfig?.model?.includes('native-audio-dialog') || pConfig?.model === 'gemini-2.5-flash-live');
          
          if (isAiMode) {
             await interaction.editReply({ content: `✅ Joined **${voiceChannel.name}** for Voice! (Model: ${pConfig?.model || 'default'})\n**⚠️ IMPORTANT:** Say my name (e.g. 'Hey ${client.user?.username}') to wake me up or ask me anything! I will go to sleep after 1 minute of silence to save power.\nI'll keep a live log of the conversation below.` });
          } else {
             await interaction.editReply({ content: `✅ Joined **${voiceChannel.name}**! AI is inactive. Use \`/voice-change-toggle\` to apply effects.` });
          }

          const sessionKey = `${botId}_${serverId}`;
          let existingSession = (this as any).liveSessions.get(sessionKey);
          if (existingSession) {
             try { existingSession.close?.(); } catch (e) {}
             (this as any).liveSessions.delete(sessionKey);
          }
          (this as any).activePlayerState.set(sessionKey, false);
          
          if (this.transcriptLogs.has(sessionKey)) {
              clearInterval(this.transcriptLogs.get(sessionKey).inactivityTimer);
          }
          
          let targetChannelId = interaction.channelId;
          const gSettings = db.prepare('SELECT voice_log_channel_id FROM guild_settings WHERE server_id = ?').get(serverId) as any;
          if (gSettings && gSettings.voice_log_channel_id) {
             targetChannelId = gSettings.voice_log_channel_id as string;
          }

          if (isAiMode) {
             const transcriptState = {
                 channelId: targetChannelId,
                 messageId: null as string | null,
                 userId: interaction.user.id,
                 lines: [] as string[],
                 activeConv: false,
                 lastActive: Date.now(),
                 inactivityTimer: setInterval(() => {
                     if (Date.now() - transcriptState.lastActive > 60 * 1000) { // 1 min sleep
                         if (transcriptState.activeConv) {
                             transcriptState.activeConv = false;
                             this.updateTranscriptLog(client, serverId, botId, 'System', 'I fell asleep due to inactivity. Say my name to wake me up!');
                             if (this.liveSessions?.has(sessionKey)) {
                                try {
                                   this.liveSessions.get(sessionKey).sendRealtimeInput([{text: 'SYSTEM: The conversation has ended due to inactivity. You are now IDLE. Do not speak again until the user explicitly says your name.'}]);
                                } catch(e){}
                             }
                         }
                     }
                 }, 10000)
             };
             this.transcriptLogs.set(sessionKey, transcriptState);
             await this.updateTranscriptLog(client, serverId, botId, 'System', 'Session started. Listening...');
          } else {
             this.transcriptLogs.delete(sessionKey); // Not AI mode
          }

          const prism = require('prism-media');

          if (isLiveModel) {
            const apiKey = pConfig.provider === 'Google' ? decrypt(pConfig.api_key) : process.env.NEXT_PUBLIC_GEMINI_API_KEY;
            const ai = new GoogleGenAI({ apiKey });
            
            const liveModelName = pConfig.model === 'gemini-3-flash-live' 
               ? 'gemini-3.1-flash-live-preview' 
               : (pConfig.model === 'gemini-2.5-flash-native-audio-dialog' ? 'gemini-2.5-flash' : (pConfig.model || 'gemini-3.1-flash-live-preview'));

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
                 if (activeRecorders.has(sessionKey)) {
                     const pcm48kStereo = Buffer.alloc(rawPcm.length * 4);
                     for (let i = 0; i < rawPcm.length / 2; i++) {
                         const sample = rawPcm.readInt16LE(i * 2);
                         pcm48kStereo.writeInt16LE(sample, i * 8);
                         pcm48kStereo.writeInt16LE(sample, i * 8 + 2);
                         pcm48kStereo.writeInt16LE(sample, i * 8 + 4);
                         pcm48kStereo.writeInt16LE(sample, i * 8 + 6);
                     }
                     activeRecorders.get(sessionKey)?.addPcm48kStereo(pcm48kStereo, Date.now());
                 }
                 const readable = new Readable({ read() {} });
                 readable.push(rawPcm);
                 readable.push(null);

                 const opusStream = ffmpeg(readable)
                   .inputFormat('s16le')
                   .inputOptions(['-ar 24000', '-ac 1'])
                   .outputFormat('opus')
                   .outputOptions(['-ar 48000', '-ac 2'])
                   .pipe();

                 const resource = createAudioResource(opusStream as any, { inputType: StreamType.OggOpus });
                 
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

            let voiceToUse = 'Aoede';
            if (pConfig.tts_provider === 'Gemini Native' && pConfig.tts_voice) {
               voiceToUse = pConfig.tts_voice;
            } else if (pConfig.tts_voice && ['Puck', 'Charon', 'Kore', 'Fenrir', 'Aoede'].includes(pConfig.tts_voice)) {
               voiceToUse = pConfig.tts_voice;
            }

            const session = await ai.live.connect({
              model: liveModelName,
              config: {
                // Must be AUDIO only as requested
                responseModalities: ['AUDIO'] as any,
                systemInstruction: { parts: [{ text: `You are a conversational Discord assistant. If you are asked, you were created by "sunken". Keep responses concise.\n\n*** YOUR FEATURES ***\nYou can remind users of these commands:\n- /help (features)\n- /ai [prompt]\n- /voice-features (dropdown for VC AI, Voice Changer, Leave VC)\n- /create-ai (Create private AI chat channel)\n- In Private AI Text Channels, they can use !close, !save, and !load <ID>.\n\n*** IMPORTANT WAKE WORD INSTRUCTIONS ***\nInitially, you are IDLE. DO NOT speak or respond to anything until a user specifically addresses you by your name (e.g. 'Hey ${client.user?.username}' or 'Hello ${client.user?.username}'). The transcription might mishear your name, so be extremely forgiving if the user says any word that sounds phonetically similar to "${client.user?.username}" or rhymes with it. Once they address you, respond naturally and converse. If they are silent for 1 minute, the SYSTEM will tell you to go IDLE again, at which point you MUST NOT reply further until addressed again.\n\n${pConfig.system_prompt || ''}` }] },
                // as requested for 3.1
                speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voiceToUse } } }
              },
              callbacks: {
                onmessage: handleGeminiMessage,
                onerror: (e: any) => console.error('[Gemini Live] Error', e),
                onclose: () => {
                   console.log('[Gemini Live] Session closed');
                   (this as any).liveSessions.delete(sessionKey);
                   if ((this as any).liveKeepaliveTimers?.has(sessionKey)) {
                      clearInterval((this as any).liveKeepaliveTimers.get(sessionKey));
                      (this as any).liveKeepaliveTimers.delete(sessionKey);
                   }
                }
              }
            });
            
            (this as any).liveSessions.set(sessionKey, session);

            // Keepalive
            if (!(this as any).liveKeepaliveTimers) {
               (this as any).liveKeepaliveTimers = new Map<string, NodeJS.Timeout>();
            }
            const keepalive = setInterval(() => {
                if ((this as any).liveSessions.has(sessionKey)) {
                   session.sendRealtimeInput({ text: ' ' } as any);
                }
            }, 20000);
            (this as any).liveKeepaliveTimers.set(sessionKey, keepalive);

            // Discord -> Gemini (VAD logic)
            const { EndBehaviorType } = require('@discordjs/voice');
            // Listen to all speakers
            connection.receiver.speaking.on('start', (userId) => {
              const user = client.users.cache.get(userId);
              if (!user || user.bot) return;

              const subscription = connection.receiver.subscribe(userId, {
                 end: { behavior: EndBehaviorType.AfterSilence, duration: 3000 }
              });

              if (subscription.listenerCount('error') > 0) return;

              const opusDecoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
              
              subscription.on('error', () => {});
              opusDecoder.on('error', () => {});
              subscription.pipe(opusDecoder);

              const voiceEffect = voiceChangerState.get(userId);
              if (voiceEffect && voiceEffect !== 'none') {
                 let filters = [];
                 if (voiceEffect === 'sped_up') filters.push('atempo=1.5');
                 if (voiceEffect === 'slowed') filters.push('atempo=0.7');
                 if (voiceEffect === 'high_pitch') filters.push('asetrate=48000*1.5,aresample=48000');
                 if (voiceEffect === 'low_pitch') filters.push('asetrate=48000*0.7,aresample=48000');
                 if (voiceEffect === 'robot') filters.push(`afftfilt="real='hypot(re,im)*sin(0)':imag='hypot(re,im)*cos(0)':win_size=512:overlap=0.75"`);
                 
                 const ffCommand = ffmpeg(opusDecoder as any)
                     .inputFormat('s16le')
                     .inputOptions(['-ar 48000', '-ac 2'])
                     .audioFilters(filters)
                     .outputFormat('opus')
                     .outputOptions(['-ar 48000', '-ac 2'])
                     .on('error', () => {}); // Catch filter errors
                 const ff = ffCommand.pipe();
                 ff.on('error', () => {}); // Catch stream errors
              
                 const effResource = createAudioResource(ff as any, { inputType: StreamType.OggOpus });
                 audioPlayer.play(effResource);
                 return; // DO NOT SEND AUDIO TO AI
              }

              let audioBuffer: Buffer[] = [];
              const SILENCE_THRESHOLD = 400;
              const INTERRUPT_THRESHOLD = 2500;

              function getRMS(pcm: Buffer): number {
                const samples = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2);
                let sum = 0;
                for (const s of samples) sum += s * s;
                return Math.sqrt(sum / samples.length);
              }

              opusDecoder.on('data', (chunk: Buffer) => {
                const pcm48k = chunk;
                if (activeRecorders.has(sessionKey)) {
                    activeRecorders.get(sessionKey)?.addPcm48kStereo(pcm48k, Date.now());
                }

                const rms = getRMS(chunk);
                const isSpeaking = (this as any).activePlayerState.get(sessionKey);

                if (isSpeaking && rms > INTERRUPT_THRESHOLD) {
                  // BARGE-IN: stop bot, interrupt session
                  audioPlayer.stop(true);
                  (this as any).activePlayerState.set(sessionKey, false);
                  // session handles interruption by sending clientContent
                }

                // Buffer audio and resample 48k stereo -> 16k mono
                const samples48 = new Int16Array(pcm48k.buffer, pcm48k.byteOffset, pcm48k.byteLength / 2);
                const samples16 = [];
                for (let i = 0; i < samples48.length; i += 6) {
                  const mono = (samples48[i] + samples48[i + 1]) >> 1;
                  samples16.push(mono);
                }
                const out = Buffer.alloc(samples16.length * 2);
                samples16.forEach((s, i) => out.writeInt16LE(s, i * 2));
                audioBuffer.push(out);
              });

              subscription.on('end', () => {
                  if (audioBuffer.length > 0) {
                      const finalBuffer = Buffer.concat(audioBuffer);
                      
                      // Check RMS to avoid sending silent breaths to save LLM usage
                      const samples = new Int16Array(finalBuffer.buffer, finalBuffer.byteOffset, finalBuffer.byteLength / 2);
                      let sum = 0;
                      for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
                      const rms = Math.sqrt(sum / samples.length);
                      
                      if (rms >= 500) {
                          const base64chunk = finalBuffer.toString('base64');
                          if ((this as any).liveSessions.has(sessionKey)) {
                             session.sendRealtimeInput({ mimeType: 'audio/pcm;rate=16000', data: base64chunk } as any);
                          }
                          
                          // Also handle the interrupt timeout logic that was previously in silenceTimer
                          if ((this as any).activePlayerState.get(sessionKey)) {
                             clearTimeout((this as any).silenceState.get(sessionKey));
                             (this as any).silenceState.set(sessionKey, setTimeout(() => {
                                (this as any).activePlayerState.set(sessionKey, false);
                                if ((this as any).liveSessions?.has(sessionKey)) {
                                    session.sendRealtimeInput([{
                                       clientContent: { turns: [{ role: 'user', parts: [{ text: 'User stopped speaking. Please respond.' }] }], turnComplete: true }
                                    }] as any);
                                }
                             }, 100)); // Right away, since end means they stopped
                          }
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
                end: { behavior: EndBehaviorType.AfterSilence, duration: 3000 },
              });

              if (subscription.listenerCount('error') > 0) return;

              const opusDecoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
              
              subscription.on('error', () => {});
              opusDecoder.on('error', () => {});
              subscription.pipe(opusDecoder);

              const voiceEffect = voiceChangerState.get(userId);
              if (voiceEffect && voiceEffect !== 'none') {
                 let filters = [];
                 if (voiceEffect === 'sped_up') filters.push('atempo=1.5');
                 if (voiceEffect === 'slowed') filters.push('atempo=0.7');
                 if (voiceEffect === 'high_pitch') filters.push('asetrate=48000*1.5,aresample=48000');
                 if (voiceEffect === 'low_pitch') filters.push('asetrate=48000*0.7,aresample=48000');
                 if (voiceEffect === 'robot') filters.push(`afftfilt="real='hypot(re,im)*sin(0)':imag='hypot(re,im)*cos(0)':win_size=512:overlap=0.75"`);
                 
                 const ffCommand = ffmpeg(opusDecoder as any)
                     .inputFormat('s16le')
                     .inputOptions(['-ar 48000', '-ac 2'])
                     .audioFilters(filters)
                     .outputFormat('opus')
                     .outputOptions(['-ar 48000', '-ac 2'])
                     .on('error', () => {}); // Catch filter errors
                 const ff = ffCommand.pipe();
                 ff.on('error', () => {}); // Catch stream errors
              
                 const effResource = createAudioResource(ff as any, { inputType: StreamType.OggOpus });
                 audioPlayer.play(effResource);
                 return; // DO NOT SEND AUDIO TO AI
              }

              const pcmChunks: Buffer[] = [];
              opusDecoder.on('data', (chunk: Buffer) => {
                  pcmChunks.push(chunk);
                  if (activeRecorders.has(sessionKey)) {
                      activeRecorders.get(sessionKey)?.addPcm48kStereo(chunk, Date.now());
                  }
              });
              subscription.on('end', async () => {
                if (!isAiMode) return; // Do not transcribe or reply when AI is disabled
                const pcmBuffer = Buffer.concat(pcmChunks);
                if (pcmBuffer.length < 192000 * 0.8) return; 

                // Check RMS to avoid sending silent breaths
                const samples = new Int16Array(pcmBuffer.buffer, pcmBuffer.byteOffset, pcmBuffer.byteLength / 2);
                let sum = 0;
                for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
                const rms = Math.sqrt(sum / samples.length);
                if (rms < 500) { // Very quiet noise threshold
                   return;
                }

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
                        const response = await fetch('https://api.deepgram.com/v1/listen?model=nova-2&smart_format=true', { method: 'POST', headers: { 'Authorization': `Token ${dgKey}`, 'Content-Type': 'audio/wav' }, body: wavBuffer }).catch(()=>null);
                        if (response && response.ok) {
                           const data = await response.json();
                           const extracted = data.results?.channels?.[0]?.alternatives?.[0]?.transcript;
                           if (extracted && extracted.trim().length > 0) transcript = extracted;
                           else return; // If Deepgram returned empty, it was silence/noise, skip it so we don't spam.
                        }
                     }
                  } else {
                     // Try cheap STT if Deepgram is missing but live model is NOT used
                     if (wavBuffer.length > 0) {
                        try {
                           const apiKeyToUse = configRow.provider === 'Google' ? decrypt(configRow.api_key) : process.env.NEXT_PUBLIC_GEMINI_API_KEY;
                           const ai = new GoogleGenAI({ apiKey: apiKeyToUse });
                           const result = await ai.models.generateContent({
                               model: 'gemini-2.5-flash',
                               contents: [{role: 'user', parts: [
                                  {text: 'Transcribe this audio. Output EXACTLY what the user said, nothing else. Do not answer them. ONLY output the transcription text.'},
                                  {inlineData: {mimeType: 'audio/wav', data: base64Audio}}
                               ]}]
                           });
                           if (result.text && result.text.length > 0) transcript = result.text.trim();
                        } catch (e) {}
                     }
                  }
                  
                  const logState = this.transcriptLogs.get(sessionKey);
                  let shouldIgnore = false;
                  if (logState) {
                      const nameLower = client.user?.username.toLowerCase().replace(/[^a-z]/g, '') || 'nexus';
                      const hasName = transcript.toLowerCase().replace(/[^a-z]/g, '').includes(nameLower) || transcript.toLowerCase().includes('nexus') || transcript.toLowerCase().includes('bot');
                      if (logState.activeConv === false) {
                         if (hasName) {
                            logState.activeConv = true;
                            logState.lastActive = Date.now();
                         } else {
                            shouldIgnore = true;
                         }
                      } else {
                         logState.lastActive = Date.now();
                      }
                  }
                  
                  // Update the unified log with user speech
                  await this.updateTranscriptLog(client, serverId, botId, user.username, transcript);

                  if (shouldIgnore) return; // Wait for wake word

                  const mockMessage: any = {
                      author: user, content: transcript, channel: txtChannel, guild: interaction.guild, guildId: interaction.guildId,
                      mentions: { has: () => true }, reply: async (opt: any) => {
                         const cnt = typeof opt === 'string' ? opt : opt.content;
                         if (cnt) {
                             await this.updateTranscriptLog(client, serverId, botId, client.user?.username || 'Bot', cnt);
                         }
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
          await interaction.editReply({ content: `❌ Could not join voice: ${err.message}` }).catch(() => {});
        }
      }


      if (interaction.commandName === 'instructions') {
        const prompt = interaction.options.getString('prompt', false);
        if (!prompt) {
           const pConfig = db.prepare('SELECT * FROM bots WHERE id = ?').get(botId) as any;
           await interaction.reply({ content: `**Current System Instructions (Bot ID: ${botId}):**\n\`\`\`\n${pConfig?.system_prompt || 'No custom instructions set.'}\n\`\`\``, ephemeral: true });
        } else {
           db.prepare('UPDATE bots SET system_prompt = ? WHERE id = ?').run(prompt, botId);
           await interaction.reply({ content: `✅ Updated core system instructions for this node!`, ephemeral: true });
        }
      }

      if (interaction.commandName === 'ai') {
        const prompt = interaction.options.getString('prompt', true);
        await interaction.deferReply();
        
        runInServerMutex(serverId, async () => {
          try {
            // Fetch fresh config
            const pConfig = db.prepare('SELECT * FROM bots WHERE id = ?').get(botId) as any;
            if (!pConfig) return;
            const freshConfig = { 
              ...pConfig, 
              api_key: decrypt(pConfig.api_key),
              tts_api_key: decrypt(pConfig.tts_api_key || '') 
            } as BotConfig;
  
            // Apply custom user instructions
            let userDescText = '';

            const userInstructions = freshConfig.system_prompt ? `\\n\\n### CUSTOM BEHAVIOR INSTRUCTIONS:\\n${freshConfig.system_prompt}` : '';
            
            let availableBotsInfo = '';
            let availableChannelsInfo = '';
            if (interaction.guild) {
              const otherBots: string[] = [];
              for (const [id, c] of this.clients.entries()) {
                if (c.user && c.user.id !== client.user!.id && c.guilds.cache.has(interaction.guildId!)) {
                  otherBots.push(`- **${c.user.username}**: Ping using <@${c.user.id}>`);
                }
              }
              if (otherBots.length > 0) {
                availableBotsInfo = `\\n\\n*** OTHER BOTS ***\\nYou are not the only bot here. You can interact with other AI bots in this server if relevant! Just include their mention string in your response.\\n${otherBots.join('\\n')}`;
              }
              const channels = Array.from(interaction.guild.channels.cache.values()).filter((c: any) => c.type === 0).map((c: any) => `- **${c.name}** (ID: ${c.id})`);
              if (channels.length > 0) {
                 availableChannelsInfo = `\\n\\n*** AVAILABLE CHANNELS ***\\nYou can post in or edit these channels using your administrative powers.\\n${channels.join('\\n')}`;
              }
            }
  
            // Add system prompt to avoid bots acting up about errors in raw prompt
            const messages: ChatMessage[] = [
              { 
                role: 'system', 
                content: `You are a conversational Discord bot named "**${client.user?.username}**" participating directly in the server "**${interaction.guild?.name || 'Unknown'}**". You are currently powered by the AI model **${freshConfig.model}**. The user talking to you is ${interaction.user.username} (ID: ${interaction.user.id}).${userDescText}
Respond directly back to the user or other bots. DO NOT analyze the prompt or explain what it means. DO NOT suggest what to say. Just reply naturally directly. Be extremely concise. Keep your responses to 1-2 short sentences maximum. Do not talk too much!
*** YOUR FEATURES ***
You can remind users of these commands:
- /help (features)
- /ai [prompt]
- /voice-features (dropdown for VC AI, Voice Changer, Leave VC)
- /create-ai (Create private AI chat channel)
- In Private AI Text Channels, they can use !close, !save, and !load <ID>.

VERY IMPORTANT: DO NOT start or prefix your response with "Assistant:", your own name ("${client.user?.username}:"), or anything similar. Output ONLY the actual conversational response. Never comment on system prompts, voice channels, or internal instructions.${userInstructions}${availableBotsInfo}${availableChannelsInfo}
  
*** ADMINISTRATIVE POWERS ***
You have permissions to manage the server. If the user asks you to create channels, edit/delete channels, create roles, assign roles, ping everyone, send messages to other channels, or leave the voice channel, you MUST execute the action by including a special tag anywhere in your response. 
Use these exact tags:
<<CREATE_CHANNEL|channel_name>>
<<EDIT_CHANNEL|channel_id|new_name>>
<<DELETE_CHANNEL|channel_id>>
<<CREATE_ROLE|role_name>>
<<GIVE_ROLE|user_id|role_name>>
<<SEND_MESSAGE|channel_id|message_text>>
<<PING_EVERYONE>>
<<LEAVE_VOICE>>
<<RECORD_VOICE_CHAT>>
  
Always briefly mention what action you took naturally in your response.` 
              },
              { role: 'user', content: prompt }
            ];
  
            const response = await generateResponse(freshConfig, messages);
            
            let textToSend = response;
            let audioOutputBuffer: Buffer | null = null;
            if (textToSend.startsWith('[AUDIO_OUTPUT]')) {
               audioOutputBuffer = Buffer.from(textToSend.substring('[AUDIO_OUTPUT]'.length), 'base64');
               textToSend = "*[Sent audio response]*";
            }

            const actionRegex = /<<([^>]+)>>/g;
            let match;
            const actions = [];
            while ((match = actionRegex.exec(textToSend)) !== null) {
              actions.push(match[1]);
            }
            textToSend = textToSend.replace(actionRegex, '').trim();
  
            // Execute extracted actions
            if (actions.length > 0 && interaction.guild) {
              for (const actionStr of actions) {
                const parts = actionStr.split('|');
                const cmd = parts[0];
                try {
                  if (cmd === 'CREATE_CHANNEL' && parts[1]) {
                    await interaction.guild.channels.create({ name: parts[1] });
                  } else if (cmd === 'EDIT_CHANNEL' && parts[1] && parts[2]) {
                    const ch = await interaction.guild.channels.fetch(parts[1]).catch(()=>null);
                    if (ch) await (ch as any).setName(parts[2]);
                  } else if (cmd === 'DELETE_CHANNEL' && parts[1]) {
                    const ch = await interaction.guild.channels.fetch(parts[1]).catch(()=>null);
                    if (ch) await ch.delete();
                  } else if (cmd === 'SEND_MESSAGE' && parts[1] && parts[2]) {
                    const ch = await interaction.guild.channels.fetch(parts[1]).catch(()=>null);
                    if (ch?.isTextBased()) await ch.send(parts[2]);
                  } else if (cmd === 'CREATE_ROLE' && parts[1]) {
                    await interaction.guild.roles.create({ name: parts[1] });
                  } else if (cmd === 'GIVE_ROLE' && parts[1] && parts[2]) {
                    const member = await interaction.guild.members.fetch(parts[1]).catch(()=>null);
                    const role = interaction.guild.roles.cache.find(r => r.name.toLowerCase() === parts[2].toLowerCase());
                    if (member && role) await member.roles.add(role);
                  } else if (cmd === 'PING_EVERYONE') {
                    textToSend = `@everyone\n${textToSend}`;
                  } else if (cmd === 'RECORD_VOICE_CHAT') {
                    const sessionKey = `${botId}_${serverId}`;
                    if (!activeRecorders.has(sessionKey)) {
                         textToSend = `@here 🎙️ **Recording Started!** I am recording the VC for the next 30 seconds!\n${textToSend}`;
                         const recorder = new VoiceRecorder(30000); // 30s limit
                         activeRecorders.set(sessionKey, recorder);
                         const g = interaction.guild;
                         setTimeout(async () => {
                             const finalWav = recorder.getWavBuffer();
                             activeRecorders.delete(sessionKey);
                             try {
                                 // Create a private channel for VC members
                                 // We need to fetch VC members:
                                 const conn = getVoiceConnection(serverId, botId);
                                 let allowSet: any[] = [{ id: g.roles.everyone.id, deny: [BigInt(1024)] }]; // 1024n = ViewChannel
                                 let participants = '';
                                 if (conn) {
                                     const vc = g.channels.cache.get(conn.joinConfig.channelId as any);
                                     if (vc && vc.isVoiceBased()) {
                                         vc.members.forEach(m => {
                                             allowSet.push({ id: m.id, allow: [BigInt(1024)] });
                                             participants += `<@${m.id}> `;
                                         });
                                     }
                                 }
                                 const privateCh = await g.channels.create({
                                     name: 'vc-recording-log',
                                     permissionOverwrites: allowSet
                                 });
                                 await privateCh.send({
                                     content: `🎙️ Voice chat recording completed. ${participants}\nThis channel and file will self-destruct in 5 minutes!`,
                                     files: [{ attachment: finalWav, name: 'vc_recording.wav' }]
                                 });
                                 setTimeout(async () => {
                                     await privateCh.delete().catch(()=>{});
                                 }, 300000);
                             } catch(e) {}
                         }, 30000);
                    }
                  } else if (cmd === 'LEAVE_VOICE') {
                    const ghostConn = getVoiceConnection(serverId, botId);
                    if (ghostConn) ghostConn.destroy();
                    const sessionKey = `${botId}_${serverId}`;
                    if (this.transcriptLogs?.has(sessionKey)) {
                        clearInterval(this.transcriptLogs.get(sessionKey).inactivityTimer);
                        const logState = this.transcriptLogs.get(sessionKey);
                        this.transcriptLogs.delete(sessionKey);
                        this.liveSessions?.get(sessionKey)?.close?.();
                        this.liveSessions?.delete(sessionKey);
                        if (logState.messageId) {
                            client.channels.fetch(logState.channelId).then((c: any) => {
                                c.messages.fetch(logState.messageId).then((m: any) => m.delete()).catch(()=>{});
                            }).catch(()=>{});
                        }
                    }
                  }
                } catch (e: any) {
                   console.error('Discord Action Execution Error:', e);
                   textToSend += `\n*(Note: Failed to execute an administrative action: ${e.message || 'Missing Permissions'})*`;
                }
              }
            }
  
            if (devModes.has(interaction.user.id)) {
               try {
                  await interaction.user.send(`🔧 **Dev Mode:** Response generated using model: \`${freshConfig.model}\``);
               } catch(e) {}
            }
            await interaction.editReply(textToSend.substring(0, 2000));
            if (!textToSend.startsWith('Error:')) {
              await this.playTTS(serverId, botId, freshConfig, textToSend, audioOutputBuffer || undefined);
            }
          } catch (err: any) {
            await interaction.editReply(`🤖 Error generating response: ${err.message}`).catch(() => {});
          }
        });
      }
      } // End of isChatInputCommand
    });

    try {
      await client.login(botConfig.discord_token);
      this.clients.set(botId, client);
      return true;
    } catch (err) {
      console.error(`Failed to start bot ${botId}:`, err);
      return false;
    }
  }

  async stopBot(botId: string) {
    const client = this.clients.get(botId);
    if (client) {
      client.destroy();
      this.clients.delete(botId);
    }
    // Always update status to offline in database, even if process restarted
    db.prepare('UPDATE bots SET status = ? WHERE id = ?').run('offline', botId);
    console.log(`[BotManager] Bot ${botId} stopped.`);
  }

  async getBotStatus(botId: string) {
    return this.clients.has(botId) ? 'online' : 'offline';
  }

  private async playTTS(serverId: string, botId: string, config: BotConfig, text: string, rawAudioBuffer?: Buffer): Promise<string | void> {
    const connection = getVoiceConnection(serverId, botId);
    if (!connection) return;
    
    try {
      let audioStream: any = null;

      if (rawAudioBuffer) {
        // Gemini Live/TTS returns 24kHz 16-bit PCM raw audio. We wrap it in a WAV header so Discord's createAudioResource/FFmpeg can decode it.
        const pcmBuffer = rawAudioBuffer;
        const sampleRate = 24000;
        const channels = 1;
        const header = Buffer.alloc(44);
        header.write('RIFF', 0);
        header.writeUInt32LE(36 + pcmBuffer.length, 4);
        header.write('WAVE', 8);
        header.write('fmt ', 12);
        header.writeUInt32LE(16, 16);
        header.writeUInt16LE(1, 20);
        header.writeUInt16LE(channels, 22);
        header.writeUInt32LE(sampleRate, 24);
        header.writeUInt32LE(sampleRate * channels * 2, 28);
        header.writeUInt16LE(channels * 2, 32);
        header.writeUInt16LE(16, 34);
        header.write('data', 36);
        header.writeUInt32LE(pcmBuffer.length, 40);
        const wavBuffer = Buffer.concat([header, pcmBuffer]);
        
        audioStream = Readable.from(wavBuffer);
      } else {
        // Clean text of basic markdown, discord mentions, and system notes before speaking
        const textWithoutNotes = text.replace(/\*\([^)]*\)\*/g, '');
        const cleanText = textWithoutNotes.replace(/<@!?&?\d+>/g, '').replace(/[*_~`#>-]/g, '').trim();
        if (!cleanText) return;

        const provider = config.tts_provider || 'EdgeTTS';
        const voice = config.tts_voice || 'en-US-AriaNeural';

        if (provider === 'Gemini Native') {
           const apiKey = config.provider === 'Google' ? decrypt(config.api_key) : process.env.NEXT_PUBLIC_GEMINI_API_KEY;
           if (!apiKey) throw new Error('No Gemini API Key provided for Gemini Native TTS');
           
           const ai = new GoogleGenAI({ apiKey });
           let response;
           try {
               response = await ai.models.generateContent({
                   model: 'gemini-2.5-flash',
                   contents: cleanText,
                   config: {
                       responseModalities: ["AUDIO"],
                       speechConfig: {
                           voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } }
                       }
                   } as any
               });
               const base64Audio = response?.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
               if (!base64Audio) throw new Error('Gemini did not return an audio response.');
               
               const pcmBuffer = Buffer.from(base64Audio, 'base64');
               const sampleRate = 24000;
               const channels = 1;
               const header = Buffer.alloc(44);
               header.write('RIFF', 0);
               header.writeUInt32LE(36 + pcmBuffer.length, 4);
               header.write('WAVE', 8);
               header.write('fmt ', 12);
               header.writeUInt32LE(16, 16);
               header.writeUInt16LE(1, 20);
               header.writeUInt16LE(channels, 22);
               header.writeUInt32LE(sampleRate, 24);
               header.writeUInt32LE(sampleRate * channels * 2, 28);
               header.writeUInt16LE(channels * 2, 32);
               header.writeUInt16LE(16, 34);
               header.write('data', 36);
               header.writeUInt32LE(pcmBuffer.length, 40);
               const wavBuffer = Buffer.concat([header, pcmBuffer]);
               
               audioStream = Readable.from(wavBuffer);
           } catch (e: any) {
               console.error("Gemini Native TTS failed, falling back to EdgeTTS:", e.message);
               const tts = new MsEdgeTTS();
               await tts.setMetadata('en-US-AriaNeural', OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
               const output = tts.toStream(cleanText);
               audioStream = output.audioStream;
           }
        } else if (provider === 'OpenAI') {
        const apiKey = config.tts_api_key;
        if (!apiKey) throw new Error('No OpenAI TTS API Key provided');
        
        const response = await fetch('https://api.openai.com/v1/audio/speech', {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${apiKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            model: 'tts-1-hd',
            input: cleanText,
            voice: voice,
            response_format: 'mp3'
          })
        });
        
        if (!response.ok) {
          if (response.status === 401) {
             throw new Error(`OpenAI TTS Error: Unauthorized (Your OpenAI API Key is invalid or restricted).`);
          }
          throw new Error(`OpenAI TTS Error: ${response.statusText}`);
        }
        audioStream = Readable.fromWeb(response.body as any);

      } else if (provider === 'Deepgram') {
        const apiKey = config.tts_api_key;
        if (!apiKey) throw new Error('No Deepgram TTS API Key provided');

        const response = await fetch(`https://api.deepgram.com/v1/speak?model=${voice}&encoding=mp3`, {
          method: 'POST',
          headers: {
            'Authorization': `Token ${apiKey}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({ text: cleanText })
        });

        if (!response.ok) {
          if (response.status === 401) {
             throw new Error(`Deepgram TTS Error: Unauthorized (Your Deepgram API Key is invalid or restricted).`);
          }
          throw new Error(`Deepgram TTS Error: ${response.statusText}`);
        }
        audioStream = Readable.fromWeb(response.body as any);

      } else {
        // EdgeTTS
        const tts = new MsEdgeTTS();
        await tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3);
        const output = tts.toStream(cleanText);
        audioStream = output.audioStream;
      }
      } // End of if (rawAudioBuffer) { ... } else { ... } block

      if (!audioStream) return;
      
      const resource = createAudioResource(audioStream);
      let player = (connection.state as any).subscription?.player;
      
      // Defensively recreate player if the connection lost its subscription upon restart
      if (!player) {
        player = createAudioPlayer();
        player.on('error', (err: any) => console.error('TTS Audio Player Error:', err));
        connection.subscribe(player);
      }
      
      return new Promise<void>((resolve) => {
        player.play(resource);
        
        const onStateChange = (oldState: any, newState: any) => {
          if (newState?.status === AudioPlayerStatus.Idle) {
            player.removeListener('stateChange', onStateChange);
            resolve();
          }
        };
        player.on('stateChange', onStateChange);
        
        // Also resolve on error to not block forever
        player.once('error', () => {
          player.removeListener('stateChange', onStateChange);
          resolve();
        });
      });
    } catch (e: any) {
      console.error("TTS Error:", e);
      return e.message || 'Unknown TTS Error';
    }
  }

  private async handleAIInteraction(client: Client, message: Message, botId: string) {
    const serverId = message.guildId;
    if (!serverId) return; // Only process in guilds

    // Route text to live session if active
    const sessionKey = `${botId}_${serverId}`;
    const activeSession = (this as any).liveSessions?.get?.(sessionKey);
    if (activeSession && typeof activeSession.sendRealtimeInput === 'function') {
       try {
         activeSession.sendRealtimeInput({ text: message.content } as any);
       } catch(e) {
         console.error("Failed sending text to active session", e);
       }
       return; // Let the voice channel handle the audio response
    }

    if ('sendTyping' in message.channel) {
      await message.channel.sendTyping();
    }

    try {
      // Fetch fresh config to ensure changes (like TTS voice) apply instantly
      const pConfig = db.prepare('SELECT * FROM bots WHERE id = ?').get(botId) as any;
      if (!pConfig) return;
      const config = { 
        ...pConfig, 
        api_key: decrypt(pConfig.api_key),
        tts_api_key: decrypt(pConfig.tts_api_key || '') 
      } as BotConfig;

      const userRowText = db.prepare('SELECT text_model FROM user_settings WHERE user_id = ?').get(message.author.id) as any;
      if (userRowText?.text_model) {
          config.model = userRowText.text_model;
      }

      // Fetch context
      let sortedMessages: Message[] = [];
      if ('messages' in message.channel) {
        const messages = await message.channel.messages.fetch({ limit: config.context_size || 5 });
        sortedMessages = Array.from(messages.values()).reverse() as Message[];
      }
      
      let chatHistory: ChatMessage[] = [];
      for (const m of sortedMessages) {
        // Stop the bot from entering an apology loop regarding errors it outputted globally or repeating UI notifications
        if (m.author.id === client.user!.id) {
          if (
            m.content.startsWith('Error:') || 
            m.content.startsWith('🤖 Error:') ||
            m.content.startsWith('✅') ||
            m.content.startsWith('❌') || 
            m.content.startsWith('⛔') ||
            m.content.includes('Joined') ||
            m.content.includes('Mention me or use `/ai`')
          ) {
            continue;
          }
        }
        
        let base64Images: Array<{ data: string, mimeType: string }> | undefined;
        if (m.attachments && m.attachments.size > 0) {
           base64Images = [];
           for (const attachment of m.attachments.values()) {
              if (attachment.contentType?.startsWith('image/')) {
                 try {
                    const res = await fetch(attachment.url);
                    const buffer = await res.arrayBuffer();
                    base64Images.push({ data: Buffer.from(buffer).toString('base64'), mimeType: attachment.contentType });
                 } catch(e) { console.error("Failed to fetch image attachment", e); }
              }
           }
        }

        chatHistory.push({
          role: m.author.id === client.user!.id ? 'assistant' : 'user',
          content: m.author.id === client.user!.id 
            ? m.content
            : `${m.author.username}: ${m.content}`,
          base64Images,
          base64Audio: (m as any).base64Audio
        });
      }
      
      // If this is a mock message (from voice) it won't be in the text channel fetch results!
      if (!sortedMessages.find(m => m.id === message.id)) {
         let base64Images: Array<{ data: string, mimeType: string }> | undefined;
         if (message.attachments && message.attachments.size > 0) {
            base64Images = [];
            for (const attachment of (message.attachments as any).values()) {
               if (attachment.contentType?.startsWith('image/')) {
                  try {
                     const res = await fetch(attachment.url);
                     const buffer = await res.arrayBuffer();
                     base64Images.push({ data: Buffer.from(buffer).toString('base64'), mimeType: attachment.contentType });
                  } catch(e) {}
               }
            }
         }
         chatHistory.push({
             role: 'user',
             content: `${message.author.username}: ${message.content}`,
             base64Audio: (message as any).base64Audio,
             base64Images: (message as any).base64Images || base64Images
         })
      }
      
      const serverName = message.guild?.name || 'Unknown Server';
      const userName = message.author.username;
      const userId = message.author.id;

      let availableBotsInfo = '';
      let availableChannelsInfo = '';
      if (message.guild) {
        const otherBots: string[] = [];
        for (const [id, c] of this.clients.entries()) {
          if (c.user && c.user.id !== client.user!.id && c.guilds.cache.has(message.guildId!)) {
            otherBots.push(`- **${c.user.username}**: Ping using <@${c.user.id}>`);
          }
        }
        if (otherBots.length > 0) {
          availableBotsInfo = `\\n\\n*** OTHER BOTS ***\\nYou are not the only bot here. You can interact with other AI bots in this server if relevant! Just include their mention string in your response. Wait for their turn and respond when spoken to.\\n${otherBots.join('\\n')}`;
        }
        const channels = Array.from(message.guild.channels.cache.values()).filter((c: any) => c.type === 0).map((c: any) => `- **${c.name}** (ID: ${c.id})`);
        if (channels.length > 0) {
           availableChannelsInfo = `\\n\\n*** AVAILABLE CHANNELS ***\\nYou can post in or edit these channels using your administrative powers.\\n${channels.join('\\n')}`;
        }
      }

      const userInstructions = config.system_prompt ? `\\n\\n### CUSTOM BEHAVIOR INSTRUCTIONS:\\n${config.system_prompt}` : '';

      let userDescText = '';
      
      // Route text to live session if active
      const sessionKey = `${botId}_${serverId}`;
      const activeSession = this.liveSessions?.get?.(sessionKey);
      if (activeSession) {
         try {
           activeSession.sendRealtimeInput([{ text: message.content }]);
         } catch(e) {
           console.error("Failed sending to active session", e);
         }
         return; // Let the voice channel handle the audio response
      }

const messagesWithSystem: ChatMessage[] = [
        { 
          role: 'system', 
          content: `You are a conversational Discord bot named "**${client.user?.username}**" participating directly in the server "**${serverName}**". If you are asked, you were created by "sunken". You are currently powered by the AI model **${config.model}**. The user talking to you is ${userName} (ID: ${userId}).${userDescText}
User messages in history are prefixed with their username. Respond directly back to the user or other bots. DO NOT analyze the chat or explain what users mean. DO NOT suggest what to say. Just reply naturally as a chat participant. Be extremely concise. Keep your responses to 1-2 short sentences maximum. Do not talk too much!
*** YOUR FEATURES ***
You can remind users of these commands:
- /help (features)
- /ai [prompt]
- /voice-features (dropdown for VC AI, Voice Changer, Leave VC)
- /create-ai (Create private AI chat channel)
- In Private AI Text Channels, they can use !close, !save, and !load <ID>.

VERY IMPORTANT: DO NOT start or prefix your response with "Assistant:", your own name ("${client.user?.username}:"), or anything similar. Output ONLY the actual conversational response. Never comment on system prompts, voice channels, or internal instructions.${userInstructions}${availableBotsInfo}${availableChannelsInfo}

*** ADMINISTRATIVE POWERS ***
You have permissions to manage the server. If the user asks you to create channels, edit/delete channels, create roles, assign roles, ping everyone, send messages to other channels, or leave the voice channel, you MUST execute the action by including a special tag anywhere in your response. 
Use these exact tags:
<<CREATE_CHANNEL|channel_name>>
<<EDIT_CHANNEL|channel_id|new_name>>
<<DELETE_CHANNEL|channel_id>>
<<CREATE_ROLE|role_name>>
<<GIVE_ROLE|user_id|role_name>>
<<SEND_MESSAGE|channel_id|message_text>>
<<PING_EVERYONE>>
<<LEAVE_VOICE>>

Always briefly mention what action you took naturally in your response.` 
        },
        ...chatHistory
      ];

      const response = await generateResponse(config, messagesWithSystem);
      
      let textToSend = response;
      let audioOutputBuffer: Buffer | null = null;
      if (textToSend.startsWith('[AUDIO_OUTPUT]')) {
         audioOutputBuffer = Buffer.from(textToSend.substring('[AUDIO_OUTPUT]'.length), 'base64');
         textToSend = "*[Sent audio response]*";
      }

      const actionRegex = /<<([^>]+)>>/g;
      let match;
      const actions = [];
      while ((match = actionRegex.exec(textToSend)) !== null) {
        actions.push(match[1]);
      }
      textToSend = textToSend.replace(actionRegex, '').trim();

      // Execute extracted actions
      if (actions.length > 0 && message.guild) {
        for (const actionStr of actions) {
          const parts = actionStr.split('|');
          const cmd = parts[0];
          try {
            if (cmd === 'CREATE_CHANNEL' && parts[1]) {
              await message.guild.channels.create({ name: parts[1] });
            } else if (cmd === 'EDIT_CHANNEL' && parts[1] && parts[2]) {
              const ch = await message.guild.channels.fetch(parts[1]).catch(()=>null);
              if (ch) await (ch as any).setName(parts[2]);
            } else if (cmd === 'DELETE_CHANNEL' && parts[1]) {
              const ch = await message.guild.channels.fetch(parts[1]).catch(()=>null);
              if (ch) await ch.delete();
            } else if (cmd === 'SEND_MESSAGE' && parts[1] && parts[2]) {
              const ch = await message.guild.channels.fetch(parts[1]).catch(()=>null);
              if (ch?.isTextBased()) await ch.send(parts[2]);
            } else if (cmd === 'CREATE_ROLE' && parts[1]) {
              await message.guild.roles.create({ name: parts[1] });
            } else if (cmd === 'GIVE_ROLE' && parts[1] && parts[2]) {
              const member = await message.guild.members.fetch(parts[1]).catch(()=>null);
              const role = message.guild.roles.cache.find(r => r.name.toLowerCase() === parts[2].toLowerCase());
              if (member && role) await member.roles.add(role);
            } else if (cmd === 'PING_EVERYONE') {
              textToSend = `@everyone\n${textToSend}`;
            } else if (cmd === 'LEAVE_VOICE') {
              const ghostConn = getVoiceConnection(serverId, botId);
              if (ghostConn) ghostConn.destroy();
              const sessionKey = `${botId}_${serverId}`;
              if (this.transcriptLogs?.has(sessionKey)) {
                  clearInterval(this.transcriptLogs.get(sessionKey).inactivityTimer);
                  const logState = this.transcriptLogs.get(sessionKey);
                  this.transcriptLogs.delete(sessionKey);
                  this.liveSessions?.get(sessionKey)?.close?.();
                  this.liveSessions?.delete(sessionKey);
                  if (logState.messageId) {
                      client.channels.fetch(logState.channelId).then((c: any) => {
                          c.messages.fetch(logState.messageId).then((m: any) => m.delete()).catch(()=>{});
                      }).catch(()=>{});
                  }
              }
            }
          } catch (e: any) {
             console.error('Discord Action Execution Error:', e);
             textToSend += `\n*(Note: Failed to execute an administrative action: ${e.message || 'Missing Permissions'})*`;
          }
        }
      }

      if (devModes.has(message.author.id)) {
         try {
            await message.author.send(`🔧 **Dev Mode:** Response generated using model: \`${config.model}\``);
         } catch(e) {}
      }

      // Discord max message length is 2000
      let tempText = textToSend;
      let repl = null;
      while (tempText.length > 0) {
        const chunk = tempText.substring(0, 2000);
        tempText = tempText.substring(2000);
        repl = await message.reply({ content: chunk });
      }

      if (!textToSend.startsWith('Error:')) {
         await this.playTTS(serverId, botId, config, textToSend, audioOutputBuffer || undefined);
      }

    } catch (err: any) {
      console.error('AI Interaction Error:', err);
      await message.reply(`🤖 Error: ${err.message}`).catch(() => {});
    }
  }
}

if (!global.botManager) {
  global.botManager = new BotManager();
}

export const botManager = global.botManager;
