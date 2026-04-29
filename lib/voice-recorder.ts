import { Buffer } from 'buffer';

export class VoiceRecorder {
  buffer: Int16Array;
  startTime: number;
  durationMs: number;
  
  constructor(durationMs: number) {
    this.durationMs = durationMs;
    // 48000 Hz, 2 channels (stereo), 16-bit
    this.buffer = new Int16Array(Math.floor(durationMs * 48000 * 2 / 1000));
    this.startTime = Date.now();
  }
  
  addPcm48kStereo(pcmBuffer: Buffer, timestampMs: number) {
     const startSample = Math.floor((timestampMs - this.startTime) * 48000 / 1000) * 2;
     if (startSample < 0 || startSample >= this.buffer.length) return;
     const samples = new Int16Array(pcmBuffer.buffer, pcmBuffer.byteOffset, pcmBuffer.byteLength / 2);
     
     for (let i = 0; i < samples.length; i++) {
        const idx = startSample + i;
        if (idx < this.buffer.length) {
           let val = this.buffer[idx] + samples[i];
           if (val > 32767) val = 32767;
           else if (val < -32768) val = -32768;
           this.buffer[idx] = val;
        }
     }
  }

  getWavBuffer() {
     const pcmBuffer = Buffer.from(this.buffer.buffer);
     const header = Buffer.alloc(44);
     header.write('RIFF', 0);
     header.writeUInt32LE(36 + pcmBuffer.length, 4);
     header.write('WAVE', 8);
     header.write('fmt ', 12);
     header.writeUInt32LE(16, 16);
     header.writeUInt16LE(1, 20);
     header.writeUInt16LE(2, 22); // stereo
     header.writeUInt32LE(48000, 24); // rate
     header.writeUInt32LE(48000 * 2 * 2, 28); // byte rate (rate * block align)
     header.writeUInt16LE(4, 32); // block align (channels * (bits/8))
     header.writeUInt16LE(16, 34); // bits per sample
     header.write('data', 36);
     header.writeUInt32LE(pcmBuffer.length, 40);
     return Buffer.concat([header, pcmBuffer]);
  }
}
