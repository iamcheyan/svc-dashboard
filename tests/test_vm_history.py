import unittest
from collections import OrderedDict
from unittest.mock import patch

from svcdash import pve, tailscale


class VmHistoryTest(unittest.TestCase):
    def test_week_history_keeps_full_span_and_distinguishes_zero_from_missing(self):
        rows = [{"time": 1000 + i, "cpu": 0.5} for i in range(600)]
        rows[0].update(cpu=0, netin=None, netout=0)
        with patch.object(pve, "_history_cache", OrderedDict()), patch.object(pve, "_pve_request", return_value=rows[::-1]):
            history = pve.get_pve_vm_history(103, "week")
        points = history["rrd"]
        self.assertTrue(history["ok"])
        self.assertEqual((points[0]["time"], points[-1]["time"]), (1000, 1599))
        self.assertEqual((points[0]["cpu"], points[-1]["cpu"]), (0, 50))
        self.assertIsNone(points[0]["netin"])
        self.assertEqual(points[0]["netout"], 0)

    def test_failed_refresh_preserves_the_last_sample_time(self):
        with patch.object(pve, "_history_cache", OrderedDict()), patch.object(
            pve, "_pve_request", side_effect=[[{"time": 1000, "mem": 42}], OSError()]
        ) as request:
            original = pve.get_pve_vm_history(103, "day")
            self.assertEqual(pve.get_pve_vm_history(103, "day"), original)
            request.assert_called_once()
            stale = pve.get_pve_vm_history(103, "day", force=True)
        self.assertTrue(stale["stale"])
        self.assertEqual(stale["rrd"], original["rrd"])
        self.assertEqual(stale["updated"], original["updated"])

    def test_public_vm_removes_connection_fields_but_keeps_readings(self):
        private_ip = ".".join(("10", "10", "0", "1"))
        vm = {"pve_url": "https://private.invalid/", "ips": [private_ip], "node": "private-node", "rrd": [{"time": 1000, "netin": 42}]}
        for public in (pve.sanitize_pve_vm_detail_for_public(vm), pve.sanitize_pve_vms_for_public({"ok": True, "vms": [vm]})["vms"][0]):
            self.assertTrue(public.keys().isdisjoint({"pve_url", "ips", "node"}))
            self.assertEqual(public["rrd"], vm["rrd"])

    def test_peer_probe_records_rtt_mode_and_actual_measurement_time(self):
        with patch.object(tailscale, "_tailscale_cmd", return_value=(0, "pong from peer via DERP(tokyo) in 45ms", "")), patch.object(tailscale.time, "time", return_value=12345):
            result = tailscale.ping_peer("peer")
        self.assertEqual((result["ok"], result["rtt_ms"], result["direct"], result["measured_at"]), (True, 45, False, 12345))
