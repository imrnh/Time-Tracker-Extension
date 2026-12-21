from __future__ import annotations

import copy
import tempfile
import time
import unittest
from zoneinfo import ZoneInfo

from fakes import FakeCloudClient, wait_until

from gnome_time_tracker.cloud import CloudSync
from gnome_time_tracker.github import AuthError, DeviceFlowError, GitHubError
from gnome_time_tracker.store import Store
from gnome_time_tracker.tokens import MemoryTokenStore

UTC = ZoneInfo("UTC")


def valid_tokens():
    now = time.time()
    return {
        "access_token": "access-token",
        "refresh_token": "refresh-token",
        "access_expires_at": now + 28800,
        "refresh_expires_at": now + 15897600,
    }


class CloudSyncTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.store = Store(self.tmp.name, tz=UTC)
        self.token_store = MemoryTokenStore()
        self.fake = FakeCloudClient(self.token_store)
        self.fake.flow_interval = 0.02
        self.cloud = CloudSync(
            self.store,
            self.fake,
            notify_callback=lambda: None,
            default_client_id="default-cid",
        )
        self.cloud.start()
        self.addCleanup(self._stop_cloud)

    def _stop_cloud(self):
        self.cloud.stop()

    def _connected_cloud(self, *, create_repo=True, repo_name="my-data"):
        self.fake.poll_results = [
            DeviceFlowError("authorization_pending"),
            DeviceFlowError("authorization_pending"),
            valid_tokens(),
        ]
        result = self.cloud.start_login("cid-123")
        self.assertTrue(result["ok"])
        self.assertTrue(
            wait_until(lambda: self.cloud.github_snapshot()["connected"], timeout=4.0),
            "login flow did not complete",
        )
        if create_repo:
            result = self.cloud.create_or_connect_repo(repo_name)
            self.assertTrue(result["ok"])
            self.assertTrue(wait_until(lambda: self._repo_ready(), timeout=4.0), "repo/sync did not complete")

    def _repo_ready(self):
        with self.store.lock:
            repo = self.store.state["github"].get("repo")
            pending = self.store.state.get("sync_pending")
            last_error = self.store.state.get("last_sync_error")
        flags = self.cloud.sync_flags()
        return bool(repo) and not pending and not flags["syncing"] and not flags["pull_needed"] and not last_error

    def _snapshot_sync(self):
        # Build the sync part of the snapshot the same way the service does.
        github = self.cloud.github_snapshot()
        flags = self.cloud.sync_flags()
        with self.store.lock:
            pending = bool(self.store.state.get("sync_pending"))
            error = str(self.store.state.get("last_sync_error") or "")
        if not github["connected"] or not github.get("repo"):
            return {"state": "not_connected", "label": "Not connected", "detail": error}
        if pending or flags["syncing"] or flags["pull_needed"] or error:
            return {"state": "pending", "label": "Sync pending", "detail": error}
        return {"state": "synced", "label": "Synced", "detail": ""}

    def test_login_device_flow_repo_setup_and_first_backup(self):
        self.store.update_github_config(login="")
        self.fake.poll_results = [
            DeviceFlowError("authorization_pending"),
            DeviceFlowError("authorization_pending"),
            valid_tokens(),
        ]
        self.assertTrue(self.cloud.start_login("cid-123")["ok"])
        self.assertTrue(
            wait_until(lambda: self.cloud.github_snapshot()["login_status"] == "awaiting", timeout=3.0)
        )
        snap = self.cloud.github_snapshot()
        self.assertEqual(snap["user_code"], "ABCD-1234")
        self.assertEqual(snap["verification_uri"], "https://github.com/login/device")
        self.assertEqual(snap["client_id"], "cid-123")
        self.assertEqual(snap["default_client_id"], "default-cid")
        self.assertEqual(self._snapshot_sync()["state"], "not_connected")

        self.assertTrue(wait_until(lambda: self.cloud.github_snapshot()["connected"], timeout=4.0))
        snap = self.cloud.github_snapshot()
        self.assertEqual(snap["login_status"], "connected")
        self.assertEqual(snap["login"], "octocat")
        self.assertEqual(snap["user_code"], "")
        self.assertEqual(snap["repo"], None)
        self.assertIsNotNone(self.token_store.load())
        self.assertEqual(self.store.state["github"]["client_id"], "cid-123")

        self.assertTrue(self.cloud.create_or_connect_repo("my-data")["ok"])
        self.assertEqual(self.cloud.github_snapshot()["repo_setup_status"], "working")
        self.assertTrue(wait_until(self._repo_ready, timeout=4.0), "repo setup + sync did not finish")
        snap = self.cloud.github_snapshot()
        self.assertEqual(snap["repo"], {
            "owner": "octocat",
            "name": "my-data",
            "full_name": "octocat/my-data",
            "branch": "main",
        })
        self.assertEqual(snap["repo_setup_status"], "idle")
        self.assertEqual(self.fake.create_calls, [("cid-123", "octocat", "my-data")])
        self.assertEqual(len(self.fake.pushed), 1)
        doc = self.fake.pushed[0]
        self.assertEqual(doc["schema"], 1)
        self.assertEqual(doc["device_id"], self.store.state["device_id"])
        self.assertNotIn("active", doc)
        self.assertEqual(self._snapshot_sync(), {"state": "synced", "label": "Synced", "detail": ""})
        self.assertEqual(self.store.state["github"]["repo"]["full_name"], "octocat/my-data")

    def test_starting_timer_does_not_push_but_stopping_does(self):
        self._connected_cloud()
        self.assertEqual(len(self.fake.pushed), 1)
        p = self.store.add_project("Thesis")
        t = self.store.add_task_type(p["id"], "Writing")
        self.cloud.wake()
        self.assertTrue(wait_until(lambda: len(self.fake.pushed) == 2, timeout=3.0))
        self.assertTrue(wait_until(self._repo_ready, timeout=3.0))
        pushes_before = len(self.fake.pushed)

        self.store.start_timer("Chapter 1", p["id"], t["id"], 0)
        self.assertFalse(self.store.state["sync_pending"])
        self.cloud.wake()
        time.sleep(0.35)
        self.assertEqual(len(self.fake.pushed), pushes_before, "active timer must not upload")

        time.sleep(0.05)
        self.store.stop_timer()
        self.assertTrue(self.store.state["sync_pending"])
        self.cloud.wake()
        self.assertTrue(wait_until(lambda: len(self.fake.pushed) == pushes_before + 1, timeout=3.0))
        self.assertTrue(wait_until(self._repo_ready, timeout=3.0))
        doc = self.fake.pushed[-1]
        self.assertNotIn("active", doc)
        self.assertEqual(len(doc["entries"]), 1)
        self.assertEqual(doc["entries"][0]["task_name"], "Chapter 1")
        self.assertEqual(doc["entries"][0]["source"], "timer")
        self.assertEqual(self._snapshot_sync()["state"], "synced")

    def test_remote_docs_are_merged_and_pushed_back(self):
        self._connected_cloud()
        base_pushes = len(self.fake.pushed)
        now = time.time()
        remote_doc = {
            "schema": 1,
            "device_id": "other-device",
            "generated_at": now,
            "projects": [{"id": "rp", "name": "Remote Project", "created_at": now, "updated_at": now, "deleted": False}],
            "task_types": [{"id": "rt", "project_id": "rp", "name": "Remote Type", "created_at": now, "updated_at": now, "deleted": False}],
            "entries": [{
                "id": "re", "project_id": "rp", "task_type_id": "rt", "task_name": "Remote Task",
                "start_ts": now - 1200, "end_ts": now - 600, "source": "manual",
                "created_at": now, "updated_at": now, "deleted": False,
            }],
        }
        self.fake.remote_docs = [copy.deepcopy(remote_doc)]
        self.assertTrue(self.cloud.sync_now()["ok"])
        self.assertTrue(wait_until(lambda: len(self.fake.pushed) == base_pushes + 1, timeout=3.0))
        self.assertTrue(wait_until(self._repo_ready, timeout=3.0))
        self.assertEqual([e["id"] for e in self.store.get_entries("rp")], ["re"])
        pushed = self.fake.pushed[-1]
        self.assertTrue(any(p["id"] == "rp" for p in pushed["projects"]))
        self.assertTrue(any(e["id"] == "re" for e in pushed["entries"]))
        self.assertEqual(self._snapshot_sync()["state"], "synced")

    def test_failed_upload_stays_pending_and_manual_sync_recovers(self):
        self._connected_cloud()
        self.fake.push_error = GitHubError("simulated offline")
        pushes_before = len(self.fake.pushed)
        p = self.store.add_project("Offline Project")
        t = self.store.add_task_type(p["id"], "Offline Type")
        self.cloud.wake()
        self.assertTrue(
            wait_until(lambda: "simulated offline" in self.store.state.get("last_sync_error", ""), timeout=3.0)
        )
        sync = self._snapshot_sync()
        self.assertEqual(sync["state"], "pending")
        self.assertEqual(sync["label"], "Sync pending")
        self.assertIn("simulated offline", sync["detail"])
        self.assertTrue(self.store.state["sync_pending"])
        self.assertEqual(len(self.fake.pushed), pushes_before)
        self.assertGreaterEqual(self.cloud._backoff, 30.0)
        self.assertGreater(self.cloud._retry_at, time.time())

        # Manual Sync now resets the delay and succeeds once the error is gone.
        self.fake.push_error = None
        self.assertTrue(self.cloud.sync_now()["ok"])
        self.assertTrue(wait_until(lambda: len(self.fake.pushed) == pushes_before + 1, timeout=3.0))
        self.assertTrue(wait_until(self._repo_ready, timeout=3.0))
        self.assertEqual(self.store.state["last_sync_error"], "")
        self.assertEqual(self._snapshot_sync()["state"], "synced")
        self.assertTrue(any(x["name"] == "Offline Project" for x in self.fake.pushed[-1]["projects"]))

    def test_pull_failure_keeps_sync_pending_and_retries(self):
        self.fake.remote_docs = []
        self.fake.pull_error = GitHubError("pull failed once")
        self._connected_cloud_no_wait()
        self.assertTrue(wait_until(lambda: "pull failed once" in self.store.state.get("last_sync_error", ""), timeout=3.0))
        sync = self._snapshot_sync()
        self.assertEqual(sync["state"], "pending")
        self.assertIn("pull failed once", sync["detail"])
        # First backup was never pushed, and a manual sync clears the delay once pull works.
        self.fake.pull_error = None
        self.assertTrue(self.cloud.sync_now()["ok"])
        self.assertTrue(wait_until(lambda: len(self.fake.pushed) >= 1, timeout=3.0))
        self.assertTrue(wait_until(self._repo_ready, timeout=3.0))
        self.assertEqual(self._snapshot_sync()["state"], "synced")

    def _connected_cloud_no_wait(self):
        self.fake.poll_results = [valid_tokens()]
        self.assertTrue(self.cloud.start_login("cid-123")["ok"])
        self.assertTrue(wait_until(lambda: self.cloud.github_snapshot()["connected"], timeout=3.0))
        self.assertTrue(self.cloud.create_or_connect_repo("my-data")["ok"])
        self.assertTrue(
            wait_until(lambda: bool(self.store.state["github"].get("repo")), timeout=3.0),
            "repository setup did not finish",
        )

    def test_auth_error_marks_reconnect_needed(self):
        self._connected_cloud()
        self.fake.push_error = AuthError("GitHub sign-in has expired. Connect GitHub again.")
        self.store.add_project("After Auth Error")
        self.cloud.wake()
        self.assertTrue(wait_until(lambda: not self.cloud.github_snapshot()["connected"], timeout=3.0))
        snap = self.cloud.github_snapshot()
        self.assertEqual(snap["login_status"], "error")
        self.assertIn("expired", snap["login_error"])
        sync = self._snapshot_sync()
        self.assertEqual(sync["state"], "not_connected")
        self.assertEqual(sync["label"], "Not connected")
        # Local data is still there and pending.
        self.assertTrue(self.store.state["sync_pending"])
        self.assertTrue(any(p["name"] == "After Auth Error" for p in self.store.active_projects_nested()))

    def test_access_denied_shows_login_error(self):
        self.fake.poll_results = [DeviceFlowError("access_denied", "GitHub sign-in was cancelled.")]
        self.assertTrue(self.cloud.start_login("cid-123")["ok"])
        self.assertTrue(
            wait_until(lambda: self.cloud.github_snapshot()["login_status"] == "error", timeout=3.0)
        )
        snap = self.cloud.github_snapshot()
        self.assertFalse(snap["connected"])
        self.assertEqual(snap["login_error"], "GitHub sign-in was cancelled.")
        self.assertEqual(snap["user_code"], "")
        self.assertIsNone(self.token_store.load())

    def test_cancel_and_disconnect(self):
        self.fake.poll_results = [DeviceFlowError("authorization_pending")] * 50
        self.fake.flow_interval = 0.5
        self.assertTrue(self.cloud.start_login("cid-123")["ok"])
        self.assertTrue(wait_until(lambda: self.cloud.github_snapshot()["login_status"] == "awaiting", timeout=3.0))
        self.assertTrue(self.cloud.cancel_login()["ok"])
        self.assertEqual(self.cloud.github_snapshot()["login_status"], "idle")
        self.assertEqual(self.cloud.github_snapshot()["user_code"], "")
        time.sleep(0.2)
        self.assertFalse(self.cloud.github_snapshot()["connected"])

        self.cloud.stop()
        self.cloud = CloudSync(self.store, self.fake)
        self.cloud.start()
        self.fake.flow_interval = 0.02
        self.fake.poll_results = [valid_tokens()]
        self._connected_cloud_from_fresh()
        self.assertEqual(self.cloud.github_snapshot()["login"], "octocat")
        self.assertIsNotNone(self.token_store.load())

        result = self.cloud.disconnect()
        self.assertTrue(result["ok"])
        snap = self.cloud.github_snapshot()
        self.assertFalse(snap["connected"])
        self.assertEqual(snap["login"], "")
        self.assertIsNone(snap["repo"])
        self.assertEqual(snap["login_status"], "idle")
        self.assertIsNone(self.token_store.load())
        self.assertEqual(self.store.state["github"]["client_id"], "cid-123")  # non-secret setting kept
        self.assertEqual(self._snapshot_sync()["state"], "not_connected")

    def _connected_cloud_from_fresh(self):
        self.assertTrue(self.cloud.start_login("cid-123")["ok"])
        self.assertTrue(wait_until(lambda: self.cloud.github_snapshot()["connected"], timeout=3.0))
        self.assertTrue(self.cloud.create_or_connect_repo("restore-data")["ok"])
        self.assertTrue(wait_until(self._repo_ready, timeout=4.0))

    def test_existing_credentials_and_repo_trigger_startup_pull(self):
        self.store.update_github_config(client_id="cid-123", login="octocat", repo=None)
        self.token_store.save(valid_tokens())
        self.store.set_repo({"owner": "octocat", "name": "existing", "full_name": "octocat/existing", "branch": "main"})
        self.cloud.stop()
        self.cloud = CloudSync(self.store, self.fake)
        snap = self.cloud.github_snapshot()
        self.assertTrue(snap["connected"])
        self.assertEqual(snap["login_status"], "connected")
        self.assertEqual(self.cloud.sync_flags(), {"syncing": False, "pull_needed": True})
        self.cloud.start()
        self.assertTrue(wait_until(self._repo_ready, timeout=3.0))
        self.assertEqual(len(self.fake.pushed), 1)
        self.assertEqual(self.fake.pushed[0]["device_id"], self.store.state["device_id"])

    def test_disconnect_keyring_failure_keeps_state(self):
        self._connected_cloud()
        self.fake.clear_error = AuthError("Cannot clear GNOME Keyring")
        result = self.cloud.disconnect()
        self.assertFalse(result["ok"])
        self.assertIn("Keyring", result["error"])
        self.assertTrue(self.cloud.github_snapshot()["connected"])
        self.assertIsNotNone(self.store.state["github"]["repo"])


if __name__ == "__main__":
    unittest.main()
