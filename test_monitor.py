import unittest
from datetime import date
from types import SimpleNamespace
from urllib.error import HTTPError, URLError
from unittest.mock import MagicMock, patch

import monitor


def response(slots):
    return {"data": {"slots": slots}}


def slot(available=True, meal="lunch", seconds=43200):
    return {"available": available, "meal": meal, "seconds": seconds}


def http_error(code, url=monitor.RESERVE, headers=None):
    return HTTPError(url, code, "error", headers or {}, None)


def ok_response(body=b"{}"):
    response = MagicMock()
    response.__enter__.return_value.read.return_value = body
    return response


def client_with(*results):
    client = monitor.TableCheck.__new__(monitor.TableCheck)
    client.opener = MagicMock()
    client.opener.open.side_effect = list(results)
    client.deadline = monitor.time.monotonic() + 60
    return client


def run_with_failure(previous):
    saved, notified = [], []
    class State:
        def load(self):
            return dict(previous)
        def save(self, state):
            saved.append(state)
    with patch.object(monitor, "GitHubState", return_value=State()), \
         patch.object(monitor, "TableCheck", side_effect=http_error(403)), \
         patch.object(monitor, "notify", side_effect=lambda *a: notified.append(a)):
        with unittest.TestCase().assertRaises(HTTPError):
            monitor.run(SimpleNamespace(test_notification=False, dry_run=False, weeks=52))
    return saved, notified


class MonitorTests(unittest.TestCase):
    def test_only_future_weekend_lunch_and_dinner_with_explicit_availability(self):
        data = response({
            "2026-10-10": {"a": slot(), "b": slot(False), "c": slot(meal="dinner", seconds=64800),
                           "g": slot(meal="other", seconds=36000)},
            "2026-10-11": {"d": slot(seconds=46800)},
            "2026-10-12": {"e": slot()},
            "2026-10-03": {"f": slot()},
        })
        self.assertEqual(monitor.candidates(data, date(2026, 10, 7)),
                         {("2026-10-10", 43200), ("2026-10-10", 64800), ("2026-10-11", 46800)})

    def test_malformed_response_is_not_treated_as_full(self):
        for data in ({}, {"data": {}}, response([]), response({"bad": {}})):
            with self.subTest(data=data), self.assertRaises(ValueError):
                monitor.candidates(data, date(2026, 10, 7))

    def test_available_flag_must_be_boolean(self):
        data = response({"2026-10-10": {"a": slot("false")}})
        with self.assertRaises(ValueError):
            monitor.candidates(data, date(2026, 10, 7))

    def test_course_parser_tracks_course_ids_and_csrf(self):
        html = '''<meta name="csrf-token" content="sample-token">
        <div class="menu-item show-more-expander">
          <input name="reservation[orders_attributes][1][menu_item_id]" value="lunch-id">
          <div><div class="menu-item-name">ランチコース</div></div>
        </div>
        <div class="menu-item"><input name="reservation[orders_attributes][2][menu_item_id]" value="dinner-id">
          <div class="menu-item-name">ディナーコース</div></div>
        <div class="menu-item"><input name="reservation[orders_attributes][3][menu_item_id]" value="new-lunch">
          <div class="menu-item-name">ランチ、ディナーコース</div></div>
        <div class="menu-item"><input name="reservation[orders_attributes][4][menu_item_id]" value="notice-id">
          <div class="menu-item-name">お店からのお知らせとお約束</div></div>'''
        token, courses = monitor.parse_page(html)
        self.assertEqual(token, "sample-token")
        self.assertEqual(courses, {"lunch-id": "ランチコース", "dinner-id": "ディナーコース",
                                   "new-lunch": "ランチ、ディナーコース"})

    def test_course_missing_raises_instead_of_silent_monitoring(self):
        with self.assertRaises(ValueError):
            monitor.parse_page('<meta name="csrf-token" content="sample-token">')

    def test_duplicate_slots_are_suppressed_but_reopening_is_not(self):
        self.assertEqual(monitor.new_slots(["A", "B"], ["A"]), ["B"])
        self.assertEqual(monitor.new_slots(["A"], []), ["A"])

    def test_times_must_match_menu_order_times(self):
        menus = {"menu_items": [{"id": "lunch-id", "online_time_steps": [[1, 43200]]},
                                {"id": "dinner-id", "online_time_steps": [[2, 46800]]}]}
        self.assertEqual(monitor.eligible_courses(menus, {"lunch-id": "ランチコース"}, 43200), ["lunch-id"])
        self.assertEqual(monitor.eligible_courses(menus, {"lunch-id": "ランチコース"}, 45000), [])

    def test_partial_scan_failure_preserves_known_availability(self):
        previous = {"available": ["2026-10-10|43200|lunch-id"], "error": None}
        saved = []
        class State:
            def load(self):
                return dict(previous)
            def save(self, state):
                saved.append(state)
        with patch.object(monitor, "GitHubState", return_value=State()), \
             patch.object(monitor, "TableCheck", side_effect=TimeoutError), \
             patch.object(monitor, "notify"):
            with self.assertRaises(TimeoutError):
                monitor.run(SimpleNamespace(test_notification=False, dry_run=False, weeks=52))
        self.assertEqual(saved, [{"available": ["2026-10-10|43200|lunch-id"],
                                  "error": "TimeoutError", "failures": 1}])

    def test_transient_errors_are_retried(self):
        for error in (http_error(429), http_error(503), URLError("reset")):
            with self.subTest(error=error), patch.object(monitor.time, "sleep"):
                client = client_with(error, ok_response(b'{"ok": true}'))
                self.assertEqual(client.get("https://example.test"), {"ok": True})
                self.assertEqual(client.opener.open.call_count, 2)

    def test_retry_honors_short_retry_after(self):
        with patch.object(monitor.time, "sleep") as sleep:
            client_with(http_error(429, headers={"Retry-After": "5"}), ok_response()).get("https://example.test")
        sleep.assert_called_once_with(5)

    def test_forbidden_is_not_retried(self):
        client = client_with(http_error(403), ok_response())
        with self.assertRaises(HTTPError):
            client.get("https://example.test")
        self.assertEqual(client.opener.open.call_count, 1)

    def test_retries_stop_after_three_attempts(self):
        client = client_with(http_error(503), http_error(503), http_error(503), ok_response())
        with patch.object(monitor.time, "sleep"), self.assertRaises(HTTPError):
            client.get("https://example.test")
        self.assertEqual(client.opener.open.call_count, 3)

    def test_error_label_shows_status_and_stage_without_url(self):
        self.assertEqual(monitor.describe_error(http_error(403)), "HTTPError 403 tablecheck")
        self.assertEqual(monitor.describe_error(http_error(409, "https://api.github.com/repos/x/y/contents/state.json")),
                         "HTTPError 409 github")
        self.assertEqual(monitor.describe_error(http_error(500, "https://private.example/secret-topic")),
                         "HTTPError 500 ntfy")
        self.assertEqual(monitor.describe_error(TimeoutError()), "TimeoutError")

    def test_error_is_notified_only_on_third_consecutive_failure(self):
        saved, notified = run_with_failure({"available": [], "error": None, "failures": 0})
        self.assertEqual(notified, [])
        self.assertEqual(saved[0]["failures"], 1)
        self.assertEqual(saved[0]["error"], "HTTPError 403 tablecheck")

        saved, notified = run_with_failure({"available": [], "error": "HTTPError 403 tablecheck", "failures": 2})
        self.assertEqual(len(notified), 1)
        self.assertEqual(saved[0]["failures"], 3)

        saved, notified = run_with_failure({"available": [], "error": "HTTPError 403 tablecheck", "failures": 3})
        self.assertEqual((saved, notified), ([], []))

    def test_old_state_without_failure_count_starts_from_zero(self):
        saved, notified = run_with_failure({"available": [], "error": "HTTPError"})
        self.assertEqual(notified, [])
        self.assertEqual(saved[0]["failures"], 1)

    def test_success_resets_failure_count(self):
        saved = []
        class State:
            def load(self):
                return {"available": [], "error": "HTTPError 403 tablecheck", "failures": 2, "checked_week": "2026-W41"}
            def save(self, state):
                saved.append(state)
        class Client:
            weeks_scanned = 7
            def scan(self, weeks):
                return []
        with patch.object(monitor, "GitHubState", return_value=State()), \
             patch.object(monitor, "TableCheck", return_value=Client()), \
             patch.object(monitor, "datetime") as clock, \
             patch("builtins.print") as printed:
            clock.now.return_value.strftime.return_value = "2026-W41"
            monitor.run(SimpleNamespace(test_notification=False, dry_run=False, weeks=52))
        self.assertEqual(saved, [{"available": [], "error": None, "failures": 0, "checked_week": "2026-W41"}])
        self.assertIn('"weeks_scanned": 7', printed.call_args.args[0])

    def test_ntfy_topic_cannot_change_request_path(self):
        with patch.dict(monitor.os.environ, {"NTFY_TOPIC": "topic/other", "NTFY_SERVER": "https://ntfy.sh"}):
            with self.assertRaises(ValueError):
                monitor.notify("test", "test")

    def scanned_weeks(self, pattern):
        """Scan weeks where 'x' has slot data and '.' is empty; return how many weeks were requested."""
        calls = []
        def timetable(day, course=None):
            index = len(calls)
            calls.append(day)
            filled = index < len(pattern) and pattern[index] == "x"
            return response({"2099-01-03": {"a": slot(False)}} if filled else {})
        client = monitor.TableCheck.__new__(monitor.TableCheck)
        client.courses = {}
        client.timetable = timetable
        with patch.object(monitor.time, "sleep"):
            self.assertEqual(client.scan(52), [])
        self.assertEqual(client.weeks_scanned, len(calls))
        return len(calls)

    def test_scan_stops_after_two_empty_weeks(self):
        self.assertEqual(self.scanned_weeks("xx.."), 4)

    def test_scan_continues_past_a_single_empty_week(self):
        self.assertEqual(self.scanned_weeks("x.x.."), 5)

    def test_unchanged_availability_refreshes_activity_in_a_new_week(self):
        saved = []
        class State:
            def load(self):
                return {"available": [], "error": None, "checked_week": "2026-W40"}
            def save(self, state):
                saved.append(state)
        class Client:
            weeks_scanned = 7
            def scan(self, weeks):
                return []
        with patch.object(monitor, "GitHubState", return_value=State()), \
             patch.object(monitor, "TableCheck", return_value=Client()), \
             patch.object(monitor, "datetime") as clock, \
             patch("builtins.print") as printed:
            clock.now.return_value.strftime.return_value = "2026-W41"
            monitor.run(SimpleNamespace(test_notification=False, dry_run=False, weeks=52))
        self.assertEqual(saved, [{"available": [], "error": None, "failures": 0, "checked_week": "2026-W41"}])
        self.assertIn('"weeks_scanned": 7', printed.call_args.args[0])


class NotificationTests(unittest.TestCase):
    def test_new_slot_notification_names_seats_not_only_lunch(self):
        notified = []
        class State:
            def load(self):
                return {"available": [], "error": None, "failures": 0, "checked_week": "2026-W41"}
            def save(self, state):
                pass
        class Client:
            weeks_scanned = 7
            courses = {"dinner-id": "おまかせコース"}
            def scan(self, weeks):
                return ["2026-10-10|64800|dinner-id"]
        with patch.dict(monitor.os.environ, {}, clear=True),              patch.object(monitor, "GitHubState", return_value=State()),              patch.object(monitor, "TableCheck", return_value=Client()),              patch.object(monitor, "notify", side_effect=lambda *a: notified.append(a)),              patch("builtins.print"):
            monitor.run(SimpleNamespace(test_notification=False, dry_run=False, weeks=52))
        title, message = notified[0]
        self.assertEqual(title, "初音鮨：2名の席に空きが出ました")
        self.assertIn("2026-10-10 18:00 おまかせコース", message)


HC_URL = "https://hc-ping.com/00000000-0000-0000-0000-000000000000"


def run_success(env, dry_run=False, ping_error=None):
    """Run one successful scan; return the URLs sent to the network and stderr lines."""
    sent, errors = [], []
    class State:
        def load(self):
            return {"available": [], "error": None, "failures": 0, "checked_week": "2026-W41"}
        def save(self, state):
            pass
    class Client:
        weeks_scanned = 7
        def scan(self, weeks):
            return []
    def fake_urlopen(request, timeout=None):
        sent.append(request.full_url)
        if ping_error:
            raise ping_error
        return ok_response()
    def fake_print(*args, file=None, **kwargs):
        if file is monitor.sys.stderr:
            errors.append(args[0])
    with patch.dict(monitor.os.environ, env, clear=True),          patch.object(monitor, "GitHubState", return_value=State()),          patch.object(monitor, "TableCheck", return_value=Client()),          patch.object(monitor, "urlopen", side_effect=fake_urlopen),          patch.object(monitor, "datetime") as clock,          patch("builtins.print", side_effect=fake_print):
        clock.now.return_value.strftime.return_value = "2026-W41"
        monitor.run(SimpleNamespace(test_notification=False, dry_run=dry_run, weeks=52))
    return sent, errors


class HealthcheckTests(unittest.TestCase):
    def test_successful_scan_pings_healthcheck(self):
        sent, _ = run_success({"HEALTHCHECK_URL": HC_URL})
        self.assertEqual(sent, [HC_URL])

    def test_no_ping_without_setting(self):
        sent, _ = run_success({})
        self.assertEqual(sent, [])

    def test_dry_run_does_not_ping(self):
        sent, _ = run_success({"HEALTHCHECK_URL": HC_URL}, dry_run=True)
        self.assertEqual(sent, [])

    def test_failed_scan_does_not_ping(self):
        with patch.dict(monitor.os.environ, {"HEALTHCHECK_URL": HC_URL}),              patch.object(monitor, "urlopen") as opened:
            run_with_failure({"available": [], "error": None, "failures": 0})
        opened.assert_not_called()

    def test_ping_failure_does_not_fail_the_run_or_leak_url(self):
        _, errors = run_success({"HEALTHCHECK_URL": HC_URL}, ping_error=URLError("down"))
        self.assertEqual(len(errors), 1)
        self.assertNotIn("hc-ping", errors[0])

    def test_non_https_url_is_not_pinged(self):
        sent, errors = run_success({"HEALTHCHECK_URL": "http://hc-ping.com/x"})
        self.assertEqual(sent, [])
        self.assertEqual(len(errors), 1)

    def test_error_label_names_healthcheck(self):
        self.assertEqual(monitor.describe_error(http_error(404, HC_URL)), "HTTPError 404 healthcheck")


if __name__ == "__main__":
    unittest.main()
