import { GoogleGenAI } from '@google/genai';
import OpenAI from 'openai';
import { Groq } from 'groq-sdk';
import { BotConfig } from './types';

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  base64Audio?: string;
  base64Images?: Array<{ data: string, mimeType: string }>;
}

export async function generateResponse(config: BotConfig, messages: ChatMessage[]): Promise<string> {
  const p = config.provider.toLowerCase();
  
  // Allow users to pass whatever target model they want, even custom gemma models
  let targetModel = config.model || 'gemini-2.5-flash';
  const requestedModel = targetModel;
  if (targetModel.includes('gemma-4')) {
    targetModel = targetModel.replace('gemma-4', 'gemma-3');
  }
  if (targetModel.includes('31b')) {
    targetModel = targetModel.replace('31b', '27b');
  }
  if (targetModel === 'gemini-3.1-flash-preview') {
    targetModel = 'gemini-3.0-flash-preview'; // fallback if 3.1 unsupported by REST
  }

  // Extract system messages natively to prevent models from thinking it's a user chat message
  const systemPrompts = messages.filter(m => m.role === 'system').map(m => m.content).join('\n');
  const chatMessages = messages.filter(m => m.role !== 'system');

  try {
    if (p === 'google') {
      const ai = new GoogleGenAI({ apiKey: config.api_key });
      
      // Google requires strict role formatting and doesn't tolerate two 'user' messages in a row well.
      let history: any[] = [];
      let systemInstructionSet = false;

      // The live-preview models do not support generateContent REST API via text. Map to standard preview model.
      if (targetModel.includes('live-preview')) {
        targetModel = targetModel.replace('live-preview', 'preview');
      } else if (targetModel === 'gemini-3-flash-live') {
        targetModel = 'gemini-3-flash-preview';
      }

      const params: any = { model: targetModel };

      let isTextRequested = false;
      if (targetModel.endsWith('-text')) {
         targetModel = targetModel.replace('-text', '');
         params.model = targetModel;
         isTextRequested = true;
      }

      if (systemPrompts && !targetModel.includes('gemma')) {
        params.systemInstruction = { role: 'system', parts: [{ text: systemPrompts }] };
        systemInstructionSet = true;
      }

      let firstUserMessageAdded = false;

      for (let m of chatMessages.slice(0, -1)) {
        const r = m.role === 'assistant' ? 'model' : 'user';
        let text = m.content;
        
        if (r === 'user' && !firstUserMessageAdded && systemPrompts && !systemInstructionSet) {
           text = `System: ${systemPrompts}\n\n${text}`;
           firstUserMessageAdded = true;
        }

        const parts: any[] = [{ text: text }];
        if (m.base64Audio && !targetModel.includes('gemma')) {
           parts.push({
             inlineData: {
                data: m.base64Audio,
                mimeType: "audio/wav"
             }
           });
        }
        if (m.base64Images) {
           for (const img of m.base64Images) {
              parts.push({ inlineData: { data: img.data, mimeType: img.mimeType } });
           }
        }

        if (history.length > 0 && history[history.length - 1].role === r) {
          history[history.length - 1].parts.push(...parts);
        } else {
          history.push({ role: r, parts: parts });
        }
      }
      
      let lastMsgData = chatMessages[chatMessages.length - 1];
      let lastMsgText = lastMsgData.content;
      if (!firstUserMessageAdded && systemPrompts && !systemInstructionSet) {
         lastMsgText = `System: ${systemPrompts}\n\n${lastMsgText}`;
         firstUserMessageAdded = true;
      }
      
      const lastParts: any[] = [{ text: lastMsgText || "Here is the audio/image. Please respond." }];
      if (lastMsgData.base64Audio && !targetModel.includes('gemma')) {
         lastParts.push({
             inlineData: {
                data: lastMsgData.base64Audio,
                mimeType: "audio/wav"
             }
         });
      }
      if (lastMsgData.base64Images) {
         for (const img of lastMsgData.base64Images) {
            lastParts.push({ inlineData: { data: img.data, mimeType: img.mimeType } });
         }
      }

      if (history.length > 0 && history[history.length - 1].role === 'user') {
        history[history.length - 1].parts.push(...lastParts);
      } else {
        history.push({ role: 'user', parts: lastParts });
      }

      params.contents = history;

      console.log(`[AI Handler] Proceeding to generateContent with targetModel: ${targetModel}, provider: ${p}`);

      try {
         const response = await ai.models.generateContent(params);
         const base64Audio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData?.data;
         if (base64Audio) {
            return `[AUDIO_OUTPUT]${base64Audio}`;
         }
         return response.text || 'No response generated.';
      } catch (genErr: any) {
         console.error('Google GenAI Error:', genErr);
         throw genErr;
      }
    }

    if (p === 'openai' || p === 'openrouter') {
      const isOR = p === 'openrouter';
      const mappedMessages = messages.map(m => {
        let content: any = m.content;
        if (m.base64Images && m.base64Images.length > 0) {
           content = [{ type: 'text', text: m.content }];
           for (const img of m.base64Images) {
              content.push({ type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.data}` } });
           }
        }
        return { role: m.role, content };
      });

      const openai = new OpenAI({
        apiKey: config.api_key,
        baseURL: isOR ? 'https://openrouter.ai/api/v1' : undefined,
        defaultHeaders: isOR ? {
          'HTTP-Referer': process.env.APP_URL || 'http://localhost:3000',
          'X-Title': 'Nexus AI Dashboard'
        } : undefined
      });

      const response = await openai.chat.completions.create({
        model: targetModel || (isOR ? 'google/gemini-2.5-flash' : 'gpt-4o-mini'),
        messages: mappedMessages as any,
      });
      return response.choices[0]?.message?.content || 'No response generated.';
    }

    if (p === 'groq') {
      const mappedMessages = messages.map(m => ({ role: m.role, content: m.content }));
      const groq = new Groq({ apiKey: config.api_key });
      const response = await groq.chat.completions.create({
        model: targetModel || 'llama3-8b-8192',
        messages: mappedMessages as any,
      });
      return response.choices[0]?.message?.content || 'No response generated.';
    }

    return 'Provider not supported.';
  } catch (err: any) {
    console.error('AI generation error:', err);
    return `Error: ${err.message}`;
  }
}
