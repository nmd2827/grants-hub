"""Builds one model in its own process, reporting progress as JSON lines."""
import json
import sys
import traceback
from pathlib import Path


def say(**kw):
    print("@@" + json.dumps(kw), flush=True)


def main(folder, opts):
    from .reconstruct import reconstruct
    from .sfm import ScanError
    folder = Path(folder)
    work = folder / "work"
    work.mkdir(exist_ok=True)
    try:
        photos = [p for p in (folder / "photos").glob("*.jpg") if p.stat().st_size]
        mesh, info = reconstruct(photos, str(work), log=lambda m, f=0: say(step=m, progress=round(float(f), 3)), **opts)
        tmp = folder / "model.tmp.stl"
        mesh.export(tmp)
        tmp.replace(folder / "model.stl")
        say(done=True, info=info)
    except ScanError as e:
        say(error=str(e))
    except MemoryError:
        say(error="The computer ran out of memory. Try again at Draft quality.")
    except Exception as e:
        traceback.print_exc()
        say(error=f"Something went wrong while building the model ({type(e).__name__}: {e}).")


if __name__ == "__main__":
    main(sys.argv[1], json.loads(sys.argv[2]))
