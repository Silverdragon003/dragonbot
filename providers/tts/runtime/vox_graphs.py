"""Optional eager CUDA graphs for fixed-shape VoxCPM2 operations on this GPU.

No change to sampling, precision, or random noise. Only replay deterministic
steps. Keep model code on disk intact. Run untuned calls normally.
"""
import torch
from functools import wraps

def _replay(fn):
    # Captured state is local to this model and a single sequential worker.
    active=None
    count=0
    fallback=False
    @wraps(fn)
    def run(*args,**kwargs):
        nonlocal active,count,fallback
        if fallback or not torch.is_inference_mode_enabled():
            return fn(*args,**kwargs)
        flat=(*args,*kwargs.values())
        def signature(v):
            if torch.is_tensor(v):
                return (v.shape,v.dtype,v.device,v.stride())
            return v
        key=(len(args),tuple(kwargs),tuple(map(signature,flat)))
        if active is None:
            if count<3:
                count+=1
                return fn(*args,**kwargs)
            if not all(not torch.is_tensor(v) or v.is_cuda for v in flat):
                return fn(*args,**kwargs)
            try:
                buffers=tuple(v.clone() if torch.is_tensor(v) else v for v in flat)
                args2=buffers[:len(args)]
                kwargs2=dict(zip(kwargs,buffers[len(args):]))
                stream=torch.cuda.Stream()
                stream.wait_stream(torch.cuda.current_stream())
                with torch.cuda.stream(stream):
                    for _ in range(2):
                        fn(*args2,**kwargs2)
                torch.cuda.current_stream().wait_stream(stream)
                graph=torch.cuda.CUDAGraph()
                with torch.cuda.graph(graph,stream=stream):
                    out=fn(*args2,**kwargs2)
                active=(key,buffers,graph,out)
            except (RuntimeError,ValueError) as exc:
                fallback=True
                print('CUDA graph unavailable for',fn.__name__,type(exc).__name__,flush=True)
                return fn(*args,**kwargs)
        if active[0]!=key:
            return fn(*args,**kwargs)
        _,buffers,graph,out=active
        for v,b in zip(flat,buffers):
            if torch.is_tensor(v):
                b.copy_(v)
        graph.replay()
        return out.clone()
    return run

def install(model):
    lm=model.tts_model
    for block in (lm.base_lm,lm.residual_lm):
        block.forward_step=_replay(block.forward_step)
    lm.feat_decoder.solve_euler=_replay(lm.feat_decoder.solve_euler)
