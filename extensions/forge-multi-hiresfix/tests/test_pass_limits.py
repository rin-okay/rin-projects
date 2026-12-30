"""Timeline and standalone tags share the same per-pass sampling limit."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from multi_hires_core import steps_and_events


class PassLimits(unittest.TestCase):
    def test_valid_rewinds_and_seed_events(self):
        resets = [dict(kind='reset', at=299, target=0) for _ in range(7)]
        resets += [dict(kind='reset', at=300, target=193), dict(kind='seed', at=299)]
        events = steps_and_events({'steps':300}, resets)
        self.assertEqual(sum(e['kind']=='step' for e in events), 2500)
        self.assertEqual(events[299]['kind'], 'seed')
        self.assertEqual(events[-1]['b'], 300)

    def test_custom_recovery_at_end_cannot_bypass_limit(self):
        resets = [dict(kind='reset', at=300, target=0, added=300) for _ in range(8)]
        with self.assertRaisesRegex(ValueError, '2500 sampling steps'):
            steps_and_events({'steps':300}, resets)
