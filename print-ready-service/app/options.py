"""Job options sent by the Print Ready page. Bounds are enforced here, at the
trust boundary, so the pipeline can assume sane values."""
from typing import Literal, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator


class Options(BaseModel):
    model_config = ConfigDict(extra="forbid")

    # 6. Print sizing. Neither given -> 10.75" wide, height proportional.
    # trim: crop empty transparent margins first, so the size given is the
    # size of the artwork itself, not of a canvas with empty space around it.
    trim: bool = True
    target_width_in: Optional[float] = Field(None, gt=0, le=120)
    target_height_in: Optional[float] = Field(None, gt=0, le=240)
    ppi: float = Field(300, ge=72, le=1200)

    # 2. AI upscaling
    upscale: Literal["auto", "2x", "4x", "off"] = "auto"

    # 3. Restoration
    restore: Literal["auto", "off", "light", "strong"] = "auto"
    restore_engine: Literal["opencv", "swinir"] = "opencv"
    sharpen: Literal["auto", "off", "light", "strong"] = "auto"

    # 4. Edge refinement
    edge_halo: bool = True
    edge_smooth: Literal["auto", "on", "off"] = "auto"
    edge_clean: bool = True
    speck_mm: float = Field(0.2, ge=0, le=2)

    # 5. Color
    brightness: float = Field(0, ge=-100, le=100)
    contrast: float = Field(0, ge=-100, le=100)
    saturation: float = Field(0, ge=-100, le=100)
    vibrance: float = Field(0, ge=-100, le=100)
    auto_color: bool = False
    printer_profile: Optional[str] = None

    # 7. DTF preparation
    underbase: bool = True
    choke_mm: float = Field(0.15, ge=0, le=2)
    spread_mm: float = Field(0, ge=0, le=2)
    min_line_mm: float = Field(0.5, ge=0.05, le=5)
    min_dot_mm: float = Field(0.5, ge=0.05, le=5)

    # 8. Export
    export_tiff: bool = False
    # DTF: the PNG as it is. DTG: the same file, brought under max_file_mb
    # (lossless first, then 8-bit palette), same pixels and PPI.
    output_type: Literal["dtf", "dtg"] = "dtf"
    max_file_mb: float = Field(10, ge=1, le=500)

    @field_validator("printer_profile")
    @classmethod
    def _profile_name(cls, value):
        if value in (None, ""):
            return None
        # A bare file name inside the profile folder — never a path.
        if "/" in value or "\\" in value or value.startswith("."):
            raise ValueError("printer_profile must be a profile file name")
        if not value.lower().endswith((".icc", ".icm")):
            raise ValueError("printer_profile must be an .icc or .icm file")
        return value
