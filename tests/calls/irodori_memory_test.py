"""Exercise Irodori's GPU recovery order without a GPU, torch or a real OOM."""
import runpy
import sys
import unittest
import weakref
from dataclasses import dataclass, replace
from pathlib import Path
from unittest.mock import Mock, call, patch

root = Path(__file__).resolve().parents[2]
entry = root / 'providers' / 'tts' / 'runtime' / 'live-irodori.py'
with patch.object(sys, 'argv', [str(entry), str(root)]):
    worker = runpy.run_path(str(entry))
IrodoriRuntime = worker['IrodoriRuntime']


class CudaOOM(RuntimeError):
    pass


@dataclass(frozen=True)
class Request:
    text: str = 'おかえり、今日も一日お疲れさま。'
    ref_wav: str = 'voice.wav'
    seed: int = 2406
    num_steps: int = 40
    rf_cuda_graph: bool = False


class MemoryTest(unittest.TestCase):
    def setUp(self):
        self.req = Request()
        self.graph = replace(self.req, rf_cuda_graph=True)
        self.cuda = Mock()
        self.cuda.OutOfMemoryError = CudaOOM
        self.cuda.mem_get_info.return_value = (0, 8192 * 1024**2)
        self.full = Mock()
        self.small = Mock()
        self.load = Mock(side_effect=[self.full, self.small])
        self.engine = IrodoriRuntime(self.cuda, self.load, True)

    def speak(self):
        return self.engine.synthesize(self.req)

    def test_graphs_on_first_and_later_requests_without_querying_free_memory(self):
        self.assertTrue(self.speak()[1])
        self.assertTrue(self.speak()[1])
        self.load.assert_called_once_with(False)
        self.assertEqual(self.full.synthesize.call_args_list, [call(self.graph, log_fn=None)] * 2)
        self.cuda.mem_get_info.assert_not_called()
        self.cuda.empty_cache.assert_not_called()

    def test_graph_oom_or_capture_error_retries_without_graph_once_and_keeps_model(self):
        for error in (CudaOOM(), RuntimeError('CUDA error: stream capture invalidated')):
            with self.subTest(error=error):
                model = Mock()
                model.synthesize.side_effect = [error, 'recovered', 'next']
                load = Mock(return_value=model)
                engine = IrodoriRuntime(self.cuda, load, True)
                self.assertEqual(engine.synthesize(self.req), ('recovered', False))
                self.assertEqual(engine.synthesize(self.req), ('next', False))
                self.assertEqual(model.synthesize.call_args_list,
                                 [call(req, log_fn=None) for req in (self.graph, self.req, self.req)])
                model.unload.assert_not_called()
                load.assert_called_once_with(False)

    def test_graph_and_plain_oom_offload_and_preserve_the_request(self):
        self.full.synthesize.side_effect = [CudaOOM(), RuntimeError('CUDA out of memory. Tried to allocate 8 MiB')]
        self.small.synthesize.side_effect = ['recovered', 'next']
        self.assertEqual(self.speak(), ('recovered', False))
        self.assertEqual(self.speak(), ('next', False))
        self.assertEqual(self.full.method_calls,
                         [call.synthesize(self.graph, log_fn=None), call.synthesize(self.req, log_fn=None), call.unload()])
        self.assertEqual(self.load.call_args_list, [call(False), call(True)])
        self.assertEqual(self.small.synthesize.call_args_list, [call(self.req, log_fn=None)] * 2)
        self.assertEqual(self.cuda.empty_cache.call_count, 2)
        self.cuda.mem_get_info.assert_not_called()

    def test_initial_load_oom_releases_partial_model_before_retry(self):
        attempts = []

        class Allocation:
            pass

        def load(low):
            attempts.append(low)
            if not low:
                partial = Allocation()
                self.partial = weakref.ref(partial)
                raise CudaOOM()
            self.assertIsNone(self.partial())
            self.cuda.empty_cache.assert_called_once_with()
            return self.small

        engine = IrodoriRuntime(self.cuda, load, True)
        self.assertFalse(engine.synthesize(self.req)[1])
        self.assertEqual(attempts, [False, True])
        self.small.synthesize.assert_called_once_with(self.req, log_fn=None)
        self.cuda.mem_get_info.assert_not_called()

    def test_plain_mode_stays_plain_and_can_still_offload(self):
        engine = IrodoriRuntime(self.cuda, self.load, False)
        self.full.synthesize.side_effect = ['first', CudaOOM()]
        self.small.synthesize.return_value = 'second'
        self.assertEqual(engine.synthesize(self.req), ('first', False))
        self.assertEqual(engine.synthesize(self.req), ('second', False))
        self.assertEqual(self.full.synthesize.call_args_list, [call(self.req, log_fn=None)] * 2)
        self.cuda.mem_get_info.assert_not_called()

    def test_oom_after_successful_graph_uses_plain_mode_before_offload(self):
        self.full.synthesize.side_effect = ['first', RuntimeError('CUDA error: out of memory'), 'second', CudaOOM()]
        self.small.synthesize.return_value = 'third'
        self.assertEqual(self.speak(), ('first', True))
        self.assertEqual(self.speak(), ('second', False))
        self.assertEqual(self.speak(), ('third', False))
        self.assertEqual(self.full.synthesize.call_args_list,
                         [call(req, log_fn=None) for req in (self.graph, self.graph, self.req, self.req)])
        self.small.synthesize.assert_called_once_with(self.req, log_fn=None)

    def test_offload_oom_stops_retrying_and_does_not_poison_later_utterances(self):
        self.full.synthesize.side_effect = CudaOOM()
        self.small.synthesize.side_effect = [CudaOOM('still full'), 'later']
        with self.assertRaisesRegex(CudaOOM, 'still full'):
            self.speak()
        self.assertEqual(self.full.synthesize.call_count, 2)
        self.assertEqual(self.small.synthesize.call_count, 1)
        self.assertEqual(self.speak(), ('later', False))
        self.assertEqual(self.load.call_count, 2)

    def test_low_memory_load_failure_does_not_loop(self):
        self.load.side_effect = [CudaOOM(), CudaOOM('load failed')]
        with self.assertRaisesRegex(CudaOOM, 'load failed'):
            self.speak()
        self.assertEqual(self.load.call_args_list, [call(False), call(True)])

    def test_unrelated_failures_do_not_hide_errors_or_disable_acceleration(self):
        self.load.side_effect = [RuntimeError('watermark'), self.full]
        self.full.synthesize.side_effect = [RuntimeError('audio'), 'next']
        with self.assertRaisesRegex(RuntimeError, 'watermark'):
            self.speak()
        with self.assertRaisesRegex(RuntimeError, 'audio'):
            self.speak()
        self.assertEqual(self.speak(), ('next', True))
        self.assertEqual(self.load.call_args_list, [call(False), call(False)])
        self.cuda.empty_cache.assert_not_called()
        self.full.unload.assert_not_called()


if __name__ == '__main__':
    unittest.main()
