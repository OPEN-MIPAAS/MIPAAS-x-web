-- Persist model_version alongside model_name on doctor_studies and patient_xray_studies
-- (docs/operations/launch-checklist.md item 2) and add optional segmentation_mask_path
-- for CT/MRI overlays.

ALTER TABLE doctor_studies ADD COLUMN IF NOT EXISTS model_version varchar(80);
ALTER TABLE doctor_studies ADD COLUMN IF NOT EXISTS segmentation_mask_path varchar(500);
ALTER TABLE patient_xray_studies ADD COLUMN IF NOT EXISTS model_version varchar(80);
