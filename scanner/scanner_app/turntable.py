"""Talks to the Arduino in the turntable."""
import threading
import time

import serial
from serial.tools import list_ports


class TurntableError(Exception):
    pass


class Turntable:
    def __init__(self, port, open_port=serial.Serial):
        self.port = port
        self._lock = threading.Lock()
        try:
            self._s = open_port(port, 115200, timeout=0.5, write_timeout=2)
        except (serial.SerialException, OSError) as e:
            raise TurntableError(f"Could not open {port}. Close the Arduino IDE if it is open, then try again.") from e
        # Opening the port restarts the Arduino; it says hello once it is up.
        end = time.time() + 5
        while time.time() < end:
            if self._read().startswith("TURNTABLE"):
                return
            self._s.write(b"ID\n")
        self._s.close()
        raise TurntableError(f"The device on {port} is not the turntable. Pick another port, or load the turntable "
                             "program onto the Arduino.")

    def _read(self):
        return self._s.readline().decode("ascii", "replace").strip()

    def move(self, deg):
        with self._lock:
            try:
                self._s.reset_input_buffer()
                self._s.write(f"MOVE {deg:.3f}\n".encode())
                end = time.time() + 5 + abs(deg) * 0.05
                while time.time() < end:
                    r = self._read()
                    if r == "OK":
                        return
                    if r.startswith("ERR"):
                        raise TurntableError(f"The turntable refused the move ({r}).")
            except (serial.SerialException, OSError) as e:
                raise TurntableError("The turntable was unplugged.") from e
            raise TurntableError("The turntable did not answer.")

    def close(self):
        try:
            self._s.close()
        except (serial.SerialException, OSError):
            pass


def ports():
    return [{"port": p.device, "name": p.description or p.device} for p in list_ports.comports()]
