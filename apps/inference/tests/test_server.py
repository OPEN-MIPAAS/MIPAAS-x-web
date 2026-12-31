"""The model service's HTTP contract (no model weights needed)."""

from __future__ import annotations

import io

import pytest

from mipaas_inference import config, server


@pytest.fixture()
def client(monkeypatch):
    monkeypatch.setattr(config, "SERVICE_KEY", "k" * 40)
    server.app.config["TESTING"] = True
    return server.app.test_client()


KEY = {"X-Service-Key": "k" * 40}


def test_health_is_open_and_everything_else_needs_the_key(client):
    assert client.get("/health").status_code == 200
    assert client.get("/v1/analyzers").status_code == 401
    assert client.get("/v1/analyzers", headers={"X-Service-Key": "wrong"}).status_code == 401
    assert client.get("/v1/analyzers", headers=KEY).status_code == 200


def test_unknown_analyser_and_missing_file(client):
    assert client.post("/v1/analyzers/unknown_modality/analyze", headers=KEY).status_code == 404
    assert client.post("/v1/analyzers/chest_xray/analyze", headers=KEY).status_code == 400


def test_lists_multimodal_analyzers(client):
    response = client.get("/v1/analyzers", headers=KEY)
    assert response.status_code == 200
    ids = {a["id"] for a in response.get_json()["analyzers"]}
    assert {
        "chest_xray",
        "brain_mri",
        "lung_ct",
        "cardiac_mri",
        "skin_dermoscopy",
        "diabetic_foot_thermography",
    }.issubset(ids)


def test_model_not_installed_is_503(client, monkeypatch, tmp_path):
    monkeypatch.setattr(config, "CXR_CHECKPOINT_PATH", tmp_path / "missing.pth")
    response = client.post(
        "/v1/analyzers/chest_xray/analyze",
        headers=KEY,
        data={"file": (io.BytesIO(b"\x89PNG\r\n\x1a\nxxxx"), "x.png")},
        content_type="multipart/form-data",
    )
    assert response.status_code == 503
    monkeypatch.setattr(config, "BRAIN_MRI_CHECKPOINT_PATH", tmp_path / "missing_mri.pth")
    mri = client.post(
        "/v1/analyzers/brain_mri/analyze",
        headers=KEY,
        data={"file": (io.BytesIO(b"\x89PNG\r\n\x1a\nxxxx"), "mri.png")},
        content_type="multipart/form-data",
    )
    assert mri.status_code == 503


def test_reading_shape_matches_what_the_api_stores(client, monkeypatch, tmp_path):
    checkpoint = tmp_path / "chexpert_ensemble.pth"
    checkpoint.write_bytes(b"x" * 2000)
    monkeypatch.setattr(config, "CXR_CHECKPOINT_PATH", checkpoint)
    monkeypatch.setattr(server.importlib.util, "find_spec", lambda name: object())
    report = {
        "model_architecture": "CheXpert ensemble",
        "model_version": "chexpert_ensemble.pth",
        "pathologies": [{"name": "Edema", "probability": 0.5, "threshold": 0.33, "positive": True, "description": "Fluid"}],
        "primary_diagnosis": "Edema",
        "severity": "HIGH",
        "clinical_summary": "The model flagged: edema (moderate confidence).",
        "recommended_actions": ["Review the image."],
        "disclaimer": "Decision support.",
        "preview_image": "data:image/png;base64,AAAA",
        "heatmap_image": None,
        "segmentation_mask_image": None,
        "measurements": [],
        "structured_assessment": None,
    }
    import mipaas_inference.chest_xray as chest

    monkeypatch.setattr(chest, "analyze_dicom_image", lambda blob, name: report)
    response = client.post(
        "/v1/analyzers/chest_xray/analyze",
        headers=KEY,
        data={"file": (io.BytesIO(b"\x89PNG\r\n\x1a\nxxxx"), "x.png")},
        content_type="multipart/form-data",
    )
    assert response.status_code == 200
    body = response.get_json()
    assert set(body) == {
        "model_name",
        "model_version",
        "findings",
        "primary_finding",
        "severity",
        "clinical_summary",
        "recommended_actions",
        "disclaimer",
        "preview_png",
        "heatmap_png",
        "segmentation_mask_png",
        "measurements",
        "structured_assessment",
    }
    assert body["findings"][0] == {"name": "Edema", "probability": 0.5, "threshold": 0.33, "positive": True, "description": "Fluid"}
    assert body["model_name"] == "CheXpert ensemble · chexpert_ensemble.pth"
    assert body["model_version"] == "chexpert_ensemble.pth"


def test_unreadable_image_is_422(client, monkeypatch, tmp_path):
    checkpoint = tmp_path / "chexpert_ensemble.pth"
    checkpoint.write_bytes(b"x" * 2000)
    monkeypatch.setattr(config, "CXR_CHECKPOINT_PATH", checkpoint)
    monkeypatch.setattr(server.importlib.util, "find_spec", lambda name: object())
    import mipaas_inference.chest_xray as chest

    def unreadable(blob, name):
        raise ValueError("Invalid or unreadable image file.")

    monkeypatch.setattr(chest, "analyze_dicom_image", unreadable)
    response = client.post(
        "/v1/analyzers/chest_xray/analyze",
        headers=KEY,
        data={"file": (io.BytesIO(b"junk"), "x.png")},
        content_type="multipart/form-data",
    )
    assert response.status_code == 422
    assert response.get_json()["error"] == "Invalid or unreadable image file."
