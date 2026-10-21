from tune_state import TuneState


def test_defaults_when_missing(tmp_path):
    s = TuneState(str(tmp_path))
    assert (s.file_changed, s.pending_ours, s.held, s.saved) == (False, False, False, {})


def test_state_survives_reload(tmp_path):
    s = TuneState(str(tmp_path)); s.file_changed = True; s.saved = {"pa": 0.045}; s.save()
    t = TuneState(str(tmp_path))
    assert t.file_changed and t.saved == {"pa": 0.045}


def test_corrupt_file_loads_defaults(tmp_path):
    (tmp_path / "tune_state.json").write_text("{nope")
    assert TuneState(str(tmp_path)).file_changed is False


def test_public_shape(tmp_path):
    s = TuneState(str(tmp_path))
    assert set(s.public()) == {"file_changed", "pending_ours", "held", "lease", "wizard", "saved"}
    assert s.public()["wizard"] is False


def test_wizard_tokens_not_persisted(tmp_path):
    s = TuneState(str(tmp_path)); s.wizards = {"a": 9e18}; s.save()
    assert s.public()["wizard"] is True
    assert TuneState(str(tmp_path)).wizards == {}


def test_last_save_at_persisted(tmp_path):
    s = TuneState(str(tmp_path)); s.file_changed = True; s.last_save_at = 1234.5; s.save()
    assert TuneState(str(tmp_path)).last_save_at == 1234.5


def test_old_state_file_with_file_changed_gets_a_conservative_save_time(tmp_path):
    (tmp_path / "tune_state.json").write_text('{"file_changed": true, "saved": {"pa": 0.04}}')
    import time
    t0 = time.time()
    assert TuneState(str(tmp_path)).last_save_at >= t0   # only a Klipper start after now clears it


def test_lease_persisted_and_public(tmp_path):
    s = TuneState(str(tmp_path)); s.held_until = 9e18; s.save()
    t = TuneState(str(tmp_path))
    assert t.held_until == 9e18 and t.public()["held"] is False and t.public()["lease"] is True
