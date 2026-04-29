import { GoogleGenAI } from '@google/genai';
import * as fs from 'fs';

async function run() {
  const ai = new GoogleGenAI({ apiKey: process.env.NEXT_PUBLIC_GEMINI_API_KEY });
  try {
     const b64 = Buffer.from('UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=', 'base64').toString('base64');
     const res = await ai.models.generateContent({
         model: 'gemini-2.5-flash',
         contents: [{ role: 'user', parts: [{ text: 'Transcribe this' }, { inlineData: { mimeType: 'audio/wav', data: b64 } }] }]
     });
     console.log("Works:", res.text);
  } catch(e: any) {
     console.error("Error:", e.message);
  }
}
run();
