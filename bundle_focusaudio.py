"""Bundle FocusAudio frontend and backend folders into ready-to-upload zip archives."""

from pathlib import Path
import zipfile

ROOT_DIR = Path(__file__).resolve().parent

REQUIRED_STRUCTURE = {
    "frontend": ["index.html", "style.css", "app.js", "_redirects"],
    "backend": ["server.py", "requirements.txt", "Dockerfile", "render.yaml"],
}


def verify_files() -> None:
    missing = []
    for folder, files in REQUIRED_STRUCTURE.items():
        folder_path = ROOT_DIR / folder
        folder_path.mkdir(parents=True, exist_ok=True)
        for filename in files:
            target = folder_path / filename
            if not target.is_file():
                missing.append(str(target.relative_to(ROOT_DIR)))

    if missing:
        missing_list = "\n  - ".join(missing)
        raise FileNotFoundError(
            f"Missing required project files:\n  - {missing_list}\n"
            "Ensure both /frontend and /backend folders are populated before bundling."
        )


def write_zip(zip_path: Path, entries: list[tuple[Path, str]]) -> None:
    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for src_path, arcname in entries:
            zf.write(src_path, arcname=arcname)


def main() -> None:
    verify_files()

    frontend_entries = [
        (ROOT_DIR / "frontend" / name, name)
        for name in REQUIRED_STRUCTURE["frontend"]
    ]
    backend_entries = [
        (ROOT_DIR / "backend" / name, name)
        for name in REQUIRED_STRUCTURE["backend"]
    ]
    complete_entries = [
        (ROOT_DIR / folder / name, f"{folder}/{name}")
        for folder, files in REQUIRED_STRUCTURE.items()
        for name in files
    ]

    frontend_zip = ROOT_DIR / "focusaudio-frontend.zip"
    backend_zip = ROOT_DIR / "focusaudio-backend.zip"
    complete_zip = ROOT_DIR / "focusaudio-complete.zip"

    write_zip(frontend_zip, frontend_entries)
    write_zip(backend_zip, backend_entries)
    write_zip(complete_zip, complete_entries)

    print(f"Created {frontend_zip.name} (ready for Netlify Drop)")
    print(f"Created {backend_zip.name}")
    print(f"Created {complete_zip.name} (contains /frontend and /backend)")


if __name__ == "__main__":
    main()
