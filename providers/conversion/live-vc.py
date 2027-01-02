"""Astra voice conversion. RVC model and runtime are installed separately.
Only reflected assistant PCM is read from the call pipe. No microphone, audio
device, file recording, network service or RVC WebUI is used by this process.
"""
import sys
import os
import base64
import json
import struct
from pathlib import Path
from types import SimpleNamespace

# Third-party progress output must stay off the framed stdout stream.
wire = sys.stdout.buffer
sys.stdout = sys.stderr
os.environ.update(HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', HF_HUB_DISABLE_TELEMETRY='1',
                  GRADIO_ANALYTICS_ENABLED='False', TORCH_FORCE_WEIGHTS_ONLY_LOAD='1')
import numpy as np
from scipy import signal
import torch
import faiss
if os.name == 'posix':
    # -I keeps the caller's Python paths out. Only the selected and checked
    # RVC checkout is allowed to provide the project's own tools and infer.
    project = Path(os.environ.pop('ASTRA_RVC_PROJECT', ''))
    if not project.is_absolute() or project != Path.cwd():
        raise RuntimeError('Invalid RVC project')
    sys.path.insert(0, str(project))
from tools.cuda_graph import configure_cuda_graph
from infer.rtrvc import RVC

# The launcher passes local catalog basenames, never browser parameters.
def asset(name, folder, suffix):
    if Path(name).name != name or Path(name).suffix.lower() != suffix or ':' in name:
        raise ValueError('Invalid RVC asset name')
    path = Path('assets', folder, name)
    if not path.is_file() or path.resolve() != Path.cwd() / path:
        raise ValueError('Missing or redirected RVC asset')
    return path.as_posix()


WEIGHTS = asset(sys.argv[1], 'weights', '.pth')
PITCH = int(sys.argv[2]) if len(sys.argv) > 2 else 0
percent = int(sys.argv[3]) if len(sys.argv) > 3 else 0
if not -24 <= PITCH <= 24 or not 0 <= percent <= 100:
    raise ValueError('Invalid RVC settings')
FORMANT, INDEX_RATE = 0., percent / 100.
INDEX = asset(sys.argv[4], 'indices', '.index') if percent else ''
DEVICE = 'cuda:0'
HOP = 200          # ms per reflected audio message
LEFT = 2000        # previous samples only; zero-filled at the start of a turn
GUARD = 80         # matches reflectedAudio.drain in live-vc.mjs
FADE = 40 * 48
SEARCH = 10 * 48
PACKET = 40 * 48
N = HOP * 24
BLEND = np.sin(np.linspace(0, np.pi/2, FADE, dtype=np.float32))**2
EMPTY = np.empty(0, dtype=np.float32)


def load_voice():
    if not torch.cuda.is_available() or torch.cuda.mem_get_info()[0] < 1700 * 2**20:
        raise RuntimeError('RVC needs GPU headroom')
    torch.set_num_threads(3)
    torch.set_num_interop_threads(1)
    faiss.omp_set_num_threads(3)
    torch.manual_seed(1926)
    if INDEX:
        # Validate the IVF-Flat header before RVC reconstructs its features.
        with open(INDEX, 'rb') as file:
            kind, dim, rows = struct.unpack('<4siq', file.read(16))
        if (kind != b'IwFl' or dim not in (256, 768) or rows < 8 or
                rows * dim * 4 > Path(INDEX).stat().st_size):
            raise RuntimeError('Invalid RVC index')
    configure_cuda_graph(DEVICE)
    settings = SimpleNamespace(device=DEVICE, is_half=True)
    model = RVC(PITCH, FORMANT, WEIGHTS, INDEX, INDEX_RATE, settings)
    dimensions = {'v1': 256, 'v2': 768}
    if (getattr(model, 'net_g', None) is None or model.version not in dimensions or
            model.tgt_sr not in (32000, 40000, 48000) or model.if_f0 != 1):
        raise RuntimeError('Unsupported RVC weights')
    # RVC does not create model.index at zero strength.
    if INDEX and (not model.index.is_trained or model.index.d != dimensions[model.version] or
                  model.index.ntotal != rows or model.big_npy.shape != (rows, dim)):
        raise RuntimeError('Incompatible RVC index')
    return model


def rms(x, rate):
    # 40 ms envelope at 10 ms intervals, measured independently on each side.
    hop = rate // 100
    padded = np.pad(x.astype(np.float64)**2, 2*hop)
    # Include the exact left and right edges of every window.
    total = np.concatenate(([0.], padded.cumsum()[hop-1::hop]))
    return np.sqrt(np.maximum(0, total[4:] - total[:-4]) / (4*hop))


def match(prev, wave):
    # Align adjacent RVC blocks by normalized waveform correlation (SOLA).
    if np.dot(prev, prev) < 1e-5:
        return 0
    seg = wave[:FADE + SEARCH].astype(np.float64)
    corr = signal.correlate(seg, prev, mode='valid', method='fft')
    total = np.concatenate(([0.], np.cumsum(seg**2)))
    return int(np.argmax(corr / np.sqrt(total[FADE:] - total[:-FADE] + 1e-8)))


class Stream:
    def __init__(self, voice):
        self.voice = voice
        self.window = np.zeros((LEFT + HOP + GUARD)*24, dtype=np.float32)
        self.previous = np.zeros(FADE, dtype=np.float32)
        self.pending = EMPTY
        self.first = True
        # The weights are shared within a call, never the previous turn's F0.
        voice.cache_pitch.zero_()
        voice.cache_pitchf.zero_()

    def render(self, block):
        self.window[:-N] = self.window[N:]
        self.window[-N:] = block
        # Filter on the continuous window rather than padding each packet.
        x = torch.from_numpy(signal.resample_poly(self.window, 2, 3)).to(DEVICE)
        raw = self.voice.infer(x, HOP*16, LEFT//10, (HOP+GUARD)//10, 'rmvpe')
        y = raw.detach().float().cpu().numpy()
        if self.voice.tgt_sr != 48000:
            y = signal.resample_poly(y, 48000, self.voice.tgt_sr)
        if len(y) != (HOP+GUARD)*48 or not np.isfinite(y).all():
            raise ValueError('invalid RVC output')
        # Transfer loudness, not the original audio. In particular avoid
        # synthesizing a buzz on digital silence or amplifying quiet tails.
        src = self.window[LEFT*24:]
        level = rms(src, 24000)
        gain = np.clip(level / np.maximum(rms(y, 48000), .001), 0., 5.)**.5
        y *= np.interp(np.arange(len(y)), np.arange(len(gain))*480, gain)
        offset = match(self.previous, y)
        y = y[offset:]
        y[:FADE] = self.previous*(1-BLEND) + y[:FADE]*BLEND
        self.previous = y[N*2:N*2+FADE].copy()
        return y[:N*2]

    def frames(self, data, final):
        incoming = np.frombuffer(data, dtype='<i2').astype(np.float32)/32768
        self.pending = np.concatenate((self.pending, incoming))
        while len(self.pending) >= N or (final and len(self.pending)):
            count = min(N, len(self.pending))
            block, self.pending = self.pending[:count], self.pending[count:]
            if count < N:
                block = np.pad(block, (0, N-count))
            # The first window starts 80 ms before the first sample. The
            # matching 80 ms of tail padding arrives in the final packet.
            cut = GUARD*48 if self.first else 0
            y = self.render(block)[cut:count*2]
            if len(y) % PACKET:
                raise ValueError('misaligned RVC tail')
            if self.first and len(y):
                y[:144] *= np.linspace(0, 1, 144)
            self.first = False
            if final and not len(self.pending) and len(y):
                y[-240:] *= np.linspace(1, 0, 240)
            pcm = np.rint(np.clip(y, -1., 1.)*32767).astype('<i2').tobytes()
            for i in range(0, len(pcm), PACKET*2):
                yield pcm[i:i+PACKET*2]


def send(**message):
    wire.write((json.dumps(message, separators=(',', ':')) + '\n').encode('ascii'))
    wire.flush()


def main():
    voice = load_voice()
    warm = Stream(voice)
    probe = (.02*np.sin(np.arange(N)*(2*np.pi*240/24000))).astype(np.float32)
    for _ in range(2):
        warm.render(probe)
    stream = None
    send(type='ready', hz=48000, sourceHz=voice.tgt_sr, version=voice.version,
         rate=percent, pitch=PITCH, vectors=voice.index.ntotal if INDEX else 0)
    for line in sys.stdin.buffer:
        if len(line) > 9000:
            break
        task = json.loads(line)
        raw = base64.b64decode(task['pcm'], validate=True)
        if not raw or len(raw)>48*120 or len(raw)%480:
            break
        if task.get('reset'):
            stream = Stream(voice)
        if stream is None:
            break
        final = task.get('final') is True
        for part in stream.frames(raw, final):
            send(type='frame', pcm=base64.b64encode(part).decode('ascii'))
        if final:
            stream = None
        send(type='done', i=task['i'])


if __name__ == '__main__':
    main()
