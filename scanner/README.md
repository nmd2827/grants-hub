# Phone Scanner

There are two versions:

- **`phone/`: phone only.** The phone takes the photos, builds the model and saves the STL. No computer. For objects up
  to about 14 cm across, standing on the printed marker disc. See [below](#phone-only-version).
- **Everything else here: with a computer.** More accurate, and also handles large objects and people.


Scan something with your phone and get a solid model, true to size, ready to print.

The phone takes the photos and shows the result. A computer on the same Wi-Fi does the heavy work, so it has to be on
and running this program. Nothing is uploaded to the internet.

## Set up (once)

1. Install [Python 3.12](https://www.python.org/downloads/) on the computer.
2. Download this folder and double-click `start-windows.bat` (on a Mac or Linux, run `start-mac-linux.command`). The
   first start downloads about 500 MB. If Windows asks about the firewall, allow **private networks**.
3. In the app, print the **marker disc** at 100% on matte paper. Measure its 100 mm bar and enter the length if it
   is off. For big things, also print the **scale card**.

## Scan

1. Point the phone's camera at the QR code in the app on the computer. The phone warns that the
   connection is not private, because the page comes from your own computer: choose Advanced or Show details, and
   continue. Allow the camera.
2. Pick what you are scanning:
   - **Small object** (up to about 14 cm / 5½ in across): stand it in the middle of the marker disc. Circle it once
     from about 30° above and once from about 50°, keeping the whole disc in frame.
   - **Something big, or a person:** lay the scale card flat beside it and walk around twice. People must sit still.
3. Take 36 to 72 photos. "Take photos by itself" does it while you move slowly.
4. Tap **Make it 3D**. Check the size, then **Save the print file**, and open the STL in Creality Print.

### What scans well

Matte, patterned or textured things. Shiny, clear, black or plain one-colour surfaces give the camera nothing to
follow: dust them with scanning spray or dry shampoo, or stick on bits of patterned tape. Use soft, even light. Do not
move the object between photos. The underside is never seen, so it comes out flat. Deep holes fill in.

## Turntable (optional)

A printed platter turned by a small stepper motor makes the photos hands-free. Open
`firmware/turntable/turntable.ino` in the Arduino IDE, choose Arduino Nano, and upload. Wire IN1–IN4 to D8–D11, driver
+ to 5V and − to GND. Glue the marker disc on top. Then start the turn from the computer.

The program switches the motor off after every move. Keep it that way: left on, this motor gets hot enough to soften
PLA.

## Phone-only version

`phone/` is a static web page. Any HTTPS host can serve it; the camera needs HTTPS. It fetches OpenCV (about 3 MB) from
a public CDN. Photos stay on the phone.

- `app.js`: screens, live camera with automatic photos, video and photo import, saved models, STL export
- `engine.js`: worker that reads the markers, solves the camera positions and builds the closed surface
- `depth.js`: depth measurement on the graphics chip (WebGL2)
- `viewer.js`: 3D preview. `disc.js`: marker disc layout and its printable PDF

It uses the same marker disc layout as the computer version, so either printed disc works with both.

## For developers

`python -m pytest tests` runs the quick checks. `python -m tests.bench turntable draft` (or `handheld`) renders photos
of an object of known size, scans it and prints the error in mm. Scans are kept in `~/3D Scans`, or `SCANNER_HOME`.

How it works: marker positions (OpenCV) or COLMAP give the camera positions, `dense.py` measures depth by plane
sweeping, `surface.py` closes the surface with screened Poisson reconstruction. PyMeshLab is GPL-licensed, which
matters if you ever distribute this.
