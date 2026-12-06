/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { ThermalPrinterConfig, PrinterConnectionType } from '../types';
import { soundEffects } from './soundEffects';
import { safeStorageGet, safeStorageSet } from './storage';
import { prependCustomHeaderToCanvas } from './frameTemplates';
import {
  prepareForHardwarePickerDialog,
  finishHardwarePickerDialog,
} from '../components/KioskNavBar';

export type PrinterErrorCategory =
  | 'none'
  | 'disconnected'
  | 'paper_jam'
  | 'paper_out'
  | 'transfer_stalled';

export interface PrinterDiagnosticReport {
  healthy: boolean;
  category: PrinterErrorCategory;
  title: string;
  message: string;
  connectionType: PrinterConnectionType;
  deviceName: string;
  paperRemainingPercent: number;
  checklist: string[];
  timestamp: number;
}

export interface PrinterDeviceStatus {
  isConnected: boolean;
  connectionType: PrinterConnectionType;
  deviceName: string;
  error?: string;
  errorCategory?: PrinterErrorCategory;
  details?: string;
}

interface AndroidPrinterNativeBridge {
  hasUsbPrinter?: () => boolean;
  connectUsb?: () => string;
  printUsbBase64?: (base64Data: string) => string;
  connectBluetooth?: () => string;
  printBluetoothBase64?: (base64Data: string) => string;
  printTcpBase64?: (ip: string, port: number, base64Data: string) => string;
  printSystemImage?: (dataUrl: string, jobName: string) => string;
  openBluetoothSettings?: () => string;
  getBridgeVersion?: () => string;
}

declare global {
  interface Window {
    AndroidPrinter?: AndroidPrinterNativeBridge;
  }
  interface USB {
    getDevices(): Promise<USBDevice[]>;
    addEventListener(type: string, listener: (event: any) => void): void;
  }
  interface USBDevice {
    configurations?: {
      configurationValue: number;
      interfaces: {
        interfaceNumber: number;
        alternates: {
          alternateSetting: number;
          interfaceClass: number;
          endpoints: {
            endpointNumber: number;
            direction: 'in' | 'out';
            type: string;
          }[];
        }[];
      }[];
    }[];
    selectAlternateInterface?: (interfaceNumber: number, alternateSetting: number) => Promise<void>;
  }
}

// Comprehensive BLE service UUIDs used by wireless ESC/POS thermal printers across vendors (VOZY G80, Xprinter 58iiB, Star, Goojprt, etc.)
const BLE_PRINTER_SERVICES = [
  '000018f0-0000-1000-8000-00805f9b34fb', // Standard Generic BLE Printer (VOZY G80 / Xprinter)
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2', // Star / Xprinter / VOZY / Goojprt BLE
  '0000ffe0-0000-1000-8000-00805f9b34fb', // HM-10 / JDY / SPP-over-BLE (VOZY G80 / 80mm POS)
  '0000ff00-0000-1000-8000-00805f9b34fb', // Zhuhai / VOZY G80 / Pos-80 / Pos-58 BLE
  '49535343-fe7d-4ae5-8fa9-9fafd205e455', // Microchip ISSC Transparent UART (VOZY G80 / Xprinter)
  '0000fee7-0000-1000-8000-00805f9b34fb', // WeChat / POS hardware printer
  '0000ae30-0000-1000-8000-00805f9b34fb', // VOZY / Deli / Paperang BLE Service
  '0000ae00-0000-1000-8000-00805f9b34fb', // 80mm BLE Receipt Printer Service
  '6e400001-b5a3-f393-e0a9-e50e24dcca9e', // Nordic UART Service (NUS)
  '00001101-0000-1000-8000-00805f9b34fb', // Classic SPP UUID
];

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, Array.from(sub));
  }
  return btoa(binary);
}

class ThermalPrinterService {
  private bluetoothDevice: BluetoothDevice | null = null;
  private bluetoothCharacteristic: BluetoothRemoteGATTCharacteristic | null = null;
  private nativeBluetoothActive = false;
  private isPrintingBusy = false;
  private btKeepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private btReconnecting = false;

  private usbDevice: USBDevice | null = null;
  private usbInterfaceNumber: number | null = null;
  private usbEndpointNumber: number | null = null;
  private nativeUsbActive = false;
  private usbPermPollTimer: ReturnType<typeof setInterval> | null = null;

  // Web Serial port for USB-Serial (CH340 / PL2303 / CP210x / FTDI) USB cord printers
  private serialPort: any = null;
  private serialBaudRate: number = 9600;

  // Wireless Wi-Fi / LAN Network Printer
  private networkIp: string = '192.168.1.100';
  private networkPort: number = 9100;

  // Local Windows Silent Print Bridge (http://127.0.0.1:19100) for zero-popup automatic OS printing
  private silentBridgeActive = false;
  private silentBridgePrinterName = '';
  private explicitVirtualMode = false;

  private currentStatus: PrinterDeviceStatus = {
    isConnected: true,
    connectionType: 'bluetooth',
    deviceName: 'VOZY G80 (Bluetooth)',
    details: 'Remembered printer • Auto-reconnects on wake & print',
  };

  private listeners: ((status: PrinterDeviceStatus) => void)[] = [];

  constructor() {
    const savedIp = safeStorageGet('snapkiosk_printer_ip');
    const savedPort = safeStorageGet('snapkiosk_printer_port');
    const savedBaud = safeStorageGet('snapkiosk_printer_baud');
    const savedName = safeStorageGet('snapkiosk_printer_name');
    this.explicitVirtualMode = safeStorageGet('snapkiosk_virtual_explicit') === 'true';
    if (savedIp) this.networkIp = savedIp;
    if (savedPort) this.networkPort = Number(savedPort) || 9100;
    if (savedBaud) this.serialBaudRate = Number(savedBaud) || 9600;

    const savedType = safeStorageGet('snapkiosk_printer_type') as PrinterConnectionType | null;
    if (savedType === 'virtual' && this.explicitVirtualMode) {
      this.currentStatus = {
        isConnected: true,
        connectionType: 'virtual',
        deviceName: 'Virtual Thermal Printer (Simulator)',
      };
    } else if (savedType === 'system') {
      this.currentStatus = {
        isConnected: true,
        connectionType: 'system',
        deviceName: savedName || 'Universal USB / Wireless System Printer',
        details: 'Prints via OS / Browser Print Spooler (USB Cord, Wi-Fi, AirPrint, Mopria)',
      };
    } else if (savedType === 'network' && savedIp) {
      this.currentStatus = {
        isConnected: true,
        connectionType: 'network',
        deviceName: savedName || `Wireless Printer (${this.networkIp}:${this.networkPort})`,
        details: 'Wi-Fi / LAN Raw ESC/POS & HTTP',
      };
    } else if (savedType === 'bluetooth' || savedType === 'usb' || savedType === 'serial') {
      const fallbackLabel =
        savedName ||
        (savedType === 'bluetooth'
          ? 'VOZY G80 (Bluetooth)'
          : savedType === 'usb'
          ? 'VOZY G80 (USB Wired)'
          : `USB-Serial Printer (${this.serialBaudRate} baud)`);
      this.currentStatus = {
        isConnected: true,
        connectionType: savedType,
        deviceName: fallbackLabel,
        details: 'Remembered printer • Auto-reconnects on wake & print',
      };
    }

    this.setupUsbHotplugListeners();
    this.setupBluetoothKeepAliveWatchdog();
    this.setupTabletLockWakeListeners();
    this.setupSilentBridgeListener();

    // Defer hardware & bridge probes until AFTER React has mounted and painted the Home Screen
    // so cold-starting the .APK after a force-close renders instantaneously with zero blank-screen delay.
    if (typeof window !== 'undefined') {
      window.setTimeout(() => {
        this.probeAndroidApkPrinterOnStartup(false);
        this.probeSilentBridge();
      }, 1500);
    }
  }

  /**
   * When running inside the Native Android .APK (window.AndroidPrinter), checks if a USB OTG
   * thermal printer is plugged in or a remembered Bluetooth printer is configured.
   * On passive cold startup (openBluetoothSocketNow = false), we avoid calling synchronous
   * RFCOMM BluetoothSocket.connect() on the WebView UI thread so the app never freezes on launch.
   */
  public probeAndroidApkPrinterOnStartup(openBluetoothSocketNow: boolean = false): boolean {
    if (typeof window === 'undefined' || !window.AndroidPrinter) return false;

    try {
      // 1. If a physical USB OTG printer is plugged into the tablet, check if permission is already granted (<1ms)
      if (window.AndroidPrinter.hasUsbPrinter?.() && window.AndroidPrinter.connectUsb) {
        const usbRes = window.AndroidPrinter.connectUsb();
        if (usbRes && usbRes.startsWith('OK:')) {
          const usbName = usbRes.slice(3) || 'VOZY G80 (USB OTG)';
          this.nativeUsbActive = true;
          this.currentStatus = {
            isConnected: true,
            connectionType: 'usb',
            deviceName: usbName,
            details: 'Connected via Native Android USB OTG Host',
          };
          safeStorageSet('snapkiosk_printer_type', 'usb');
          safeStorageSet('snapkiosk_printer_name', usbName);
          this.notify();
          return true;
        } else if (usbRes && (usbRes.startsWith('PENDING:') || usbRes.includes('tap Allow'))) {
          this.startAndroidUsbPermissionPolling();
        }
      }

      // 2. If already connected via native Bluetooth or USB, don't overwrite
      if (this.nativeBluetoothActive || this.nativeUsbActive) return true;

      // 3. If Bluetooth was remembered, keep it marked ready without blocking the UI thread on cold boot.
      // Only open the synchronous RFCOMM socket immediately if explicitly requested (openBluetoothSocketNow = true).
      const savedType = safeStorageGet('snapkiosk_printer_type');
      const savedName = safeStorageGet('snapkiosk_printer_name');
      if (savedType === 'bluetooth') {
        if (!openBluetoothSocketNow) {
          this.currentStatus = {
            isConnected: true,
            connectionType: 'bluetooth',
            deviceName: savedName || 'VOZY G80 (Bluetooth)',
            details: 'Paired via Android Bluetooth SPP • Instant print ready',
          };
          this.notify();
          return true;
        }

        if (window.AndroidPrinter.connectBluetooth) {
          const btRes = window.AndroidPrinter.connectBluetooth();
          if (btRes && btRes.startsWith('OK:')) {
            const devName = btRes.slice(3) || 'VOZY G80 (Bluetooth)';
            this.nativeBluetoothActive = true;
            this.currentStatus = {
              isConnected: true,
              connectionType: 'bluetooth',
              deviceName: devName,
              details: 'Connected via Native Android Bluetooth SPP',
            };
            safeStorageSet('snapkiosk_printer_type', 'bluetooth');
            safeStorageSet('snapkiosk_printer_name', devName);
            this.notify();
            return true;
          }
        }
      }
    } catch {
      // Ignore startup probe errors
    }
    return false;
  }

  private startAndroidUsbPermissionPolling() {
    if (this.usbPermPollTimer) {
      clearInterval(this.usbPermPollTimer);
      this.usbPermPollTimer = null;
    }
    let attempts = 0;
    this.usbPermPollTimer = setInterval(() => {
      attempts++;
      if (attempts > 40 || typeof window === 'undefined' || !window.AndroidPrinter?.connectUsb) {
        if (this.usbPermPollTimer) clearInterval(this.usbPermPollTimer);
        this.usbPermPollTimer = null;
        return;
      }
      try {
        if (!window.AndroidPrinter.hasUsbPrinter?.()) return;
        const res = window.AndroidPrinter.connectUsb();
        if (res && res.startsWith('OK:')) {
          if (this.usbPermPollTimer) clearInterval(this.usbPermPollTimer);
          this.usbPermPollTimer = null;
          const usbName = res.slice(3) || 'VOZY G80 (USB OTG)';
          this.nativeUsbActive = true;
          this.currentStatus = {
            isConnected: true,
            connectionType: 'usb',
            deviceName: usbName,
            details: 'Connected via Native Android USB OTG Host',
          };
          safeStorageSet('snapkiosk_printer_type', 'usb');
          safeStorageSet('snapkiosk_printer_name', usbName);
          this.notify();
        }
      } catch {
        // Wait for next poll tick
      }
    }, 600);
  }

  private setupSilentBridgeListener() {
    if (typeof window === 'undefined') return;
    window.addEventListener('message', (e: MessageEvent) => {
      if (e.data && e.data.type === 'JCV_BRIDGE_STATUS' && e.data.ok) {
        this.markSilentBridgeConnected(e.data.printerName || 'EPSON / USB Thermal Printer');
      }
    });
  }

  private markSilentBridgeConnected(printerName: string) {
    this.silentBridgeActive = true;
    this.silentBridgePrinterName = printerName;
    if (
      this.currentStatus.connectionType === 'virtual' ||
      this.currentStatus.connectionType === 'system'
    ) {
      this.currentStatus = {
        isConnected: true,
        connectionType: 'system',
        deviceName: `${printerName} (Auto-Print Ready)`,
        details: 'Silent Direct Spooler Active — Prints automatically with no pop-up window',
      };
      safeStorageSet('snapkiosk_printer_type', 'system');
      this.notify();
    }
  }

  public async probeSilentBridge(): Promise<boolean> {
    if (typeof window === 'undefined') return false;
    // Skip Windows desktop localhost bridge probe when running inside the Android .APK
    if (window.AndroidPrinter || window.location.protocol === 'file:') {
      return false;
    }

    const endpoints = ['http://127.0.0.1:19100/status', 'http://localhost:19100/status'];
    for (const url of endpoints) {
      try {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 1000);
        const res = await fetch(url, {
          method: 'GET',
          signal: controller.signal,
        });
        clearTimeout(t);
        if (res.ok) {
          const data = await res.json();
          if (data && data.ok) {
            this.markSilentBridgeConnected(data.printerName || 'EPSON / USB Thermal Printer');
            return true;
          }
        }
      } catch {
        // Try simple no-cors probe to detect if port 19100 is listening when CORS headers are filtered
        try {
          const controller = new AbortController();
          const t = setTimeout(() => controller.abort(), 900);
          const res = await fetch(url, {
            method: 'GET',
            mode: 'no-cors',
            signal: controller.signal,
          });
          clearTimeout(t);
          if (res && (res.ok || res.type === 'opaque')) {
            this.markSilentBridgeConnected('EPSON / USB Thermal Printer');
            return true;
          }
        } catch {
          // Port 19100 not reachable on this host
        }
      }
    }

    return this.silentBridgeActive;
  }

  public isSilentBridgeActive(): boolean {
    return this.silentBridgeActive;
  }

  private setupUsbHotplugListeners() {
    if (typeof navigator !== 'undefined' && 'usb' in navigator && navigator.usb) {
      // Auto-reconnect previously authorized WebUSB printer on startup
      this.reconnectRememberedUsb().catch(() => {});

      // Hotplug: automatically connect when USB cord is plugged in
      navigator.usb.addEventListener('connect', async (event: any) => {
        if (event?.device) {
          await this.openAndClaimUsbDevice(event.device).catch(() => {});
        }
      });

      navigator.usb.addEventListener('disconnect', (event: any) => {
        if (this.usbDevice && event?.device === this.usbDevice) {
          const rememberedName =
            safeStorageGet('snapkiosk_printer_name') ||
            this.currentStatus.deviceName ||
            'USB Cord Printer';
          this.usbDevice = null;
          this.usbInterfaceNumber = null;
          this.usbEndpointNumber = null;
          this.currentStatus = {
            isConnected: false,
            connectionType: 'usb',
            deviceName: rememberedName,
            errorCategory: 'disconnected',
            error: 'USB printer cable disconnected. Reconnect the USB / OTG cable and tap Check Connection.',
            details: 'Remembered USB printer — auto-reconnects when cable is plugged back in',
          };
          this.notify();
        }
      });
    }

    if (typeof navigator !== 'undefined' && 'serial' in navigator) {
      this.reconnectRememberedSerial().catch(() => {});
    }
  }

  /**
   * Automatically wakes and re-establishes Bluetooth, USB, or Serial printer connections
   * whenever the tablet screen is unlocked (`visibilitychange` -> `visible`), window regains focus,
   * or the user touches the screen after a lock cycle.
   */
  private lastWakeAttemptTs = 0;

  private setupTabletLockWakeListeners() {
    if (typeof window === 'undefined') return;

    const handleWakeUp = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - this.lastWakeAttemptTs < 1500) return;
      this.lastWakeAttemptTs = now;
      this.wakeAndReconnectRememberedPrinter().catch(() => {});
    };

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
          handleWakeUp();
        }
      });
    }

    window.addEventListener('focus', handleWakeUp);
    window.addEventListener('pageshow', handleWakeUp);
    window.addEventListener('pointerdown', handleWakeUp, { passive: true });
    window.addEventListener('touchstart', handleWakeUp, { passive: true });
  }

  public async wakeAndReconnectRememberedPrinter(): Promise<boolean> {
    if (this.isPrintingBusy) return true;

    // On Android APK, also check if user just plugged in USB OTG or just returned from Android Bluetooth Settings
    if (typeof window !== 'undefined' && window.AndroidPrinter) {
      if (window.AndroidPrinter.hasUsbPrinter?.() && !this.nativeUsbActive) {
        const okUsb = await this.reconnectRememberedUsb();
        if (okUsb) return true;
      }
    }

    const savedType =
      (safeStorageGet('snapkiosk_printer_type') as PrinterConnectionType | null) ||
      this.currentStatus.connectionType;

    if (savedType === 'bluetooth') {
      return await this.reconnectRememberedBluetooth();
    }
    if (savedType === 'usb') {
      return await this.reconnectRememberedUsb();
    }
    if (savedType === 'serial') {
      return await this.reconnectRememberedSerial();
    }
    return true;
  }

  private async reconnectRememberedBluetooth(): Promise<boolean> {
    // 1. Check Native Android Bluetooth SPP Bridge first
    if (typeof window !== 'undefined' && window.AndroidPrinter?.connectBluetooth) {
      try {
        const res = window.AndroidPrinter.connectBluetooth();
        if (res && res.startsWith('OK:')) {
          const devName = res.slice(3) || safeStorageGet('snapkiosk_printer_name') || 'VOZY G80 (Bluetooth)';
          this.nativeBluetoothActive = true;
          this.currentStatus = {
            isConnected: true,
            connectionType: 'bluetooth',
            deviceName: devName,
            details: 'Remembered & Connected via Android Bluetooth SPP',
          };
          safeStorageSet('snapkiosk_printer_type', 'bluetooth');
          safeStorageSet('snapkiosk_printer_name', devName);
          this.notify();
          return true;
        }
      } catch {}
    }

    // 2. If BluetoothDevice handle is still in memory from before the tablet locked
    if (this.bluetoothDevice) {
      if (this.bluetoothDevice.gatt?.connected && this.bluetoothCharacteristic) {
        return true;
      }
      const ok = await this.trySilentBluetoothReconnect(this.bluetoothDevice);
      if (ok) return true;
    }

    // 3. Query Chrome Web Bluetooth persistent permissions (`navigator.bluetooth.getDevices()`)
    if (typeof navigator !== 'undefined' && 'bluetooth' in navigator && navigator.bluetooth) {
      const btNav = navigator.bluetooth as any;
      if (typeof btNav.getDevices === 'function') {
        try {
          const devices: BluetoothDevice[] = await btNav.getDevices();
          if (devices && devices.length > 0) {
            const savedId = safeStorageGet('snapkiosk_printer_id');
            const savedName = (safeStorageGet('snapkiosk_printer_name') || '').toLowerCase();
            const matched =
              devices.find((d) => savedId && d.id === savedId) ||
              devices.find((d) => savedName && (d.name || '').toLowerCase() === savedName) ||
              devices.find((d) => /vozy|g80|xprinter|58iib|printer|pos/i.test(d.name || '')) ||
              devices[0];
            if (matched) {
              return await this.trySilentBluetoothReconnect(matched);
            }
          }
        } catch {}
      }
    }

    return false;
  }

  private async reconnectRememberedUsb(): Promise<boolean> {
    // 1. Check Native Android USB OTG Host Bridge
    if (typeof window !== 'undefined' && window.AndroidPrinter?.connectUsb) {
      try {
        const res = window.AndroidPrinter.connectUsb();
        if (res && res.startsWith('OK:')) {
          const usbName = res.slice(3) || safeStorageGet('snapkiosk_printer_name') || 'VOZY G80 (USB Wired)';
          this.nativeUsbActive = true;
          this.currentStatus = {
            isConnected: true,
            connectionType: 'usb',
            deviceName: usbName,
            details: 'Remembered & Connected via Android USB OTG',
          };
          safeStorageSet('snapkiosk_printer_type', 'usb');
          safeStorageSet('snapkiosk_printer_name', usbName);
          this.notify();
          return true;
        }
      } catch {}
    }

    // 2. If WebUSB device is already open and claimed
    if (this.usbDevice && (this.usbDevice as any).opened && this.usbEndpointNumber !== null) {
      return true;
    }

    // 3. Re-open from in-memory usbDevice or `navigator.usb.getDevices()`
    if (this.usbDevice) {
      try {
        return await this.openAndClaimUsbDevice(this.usbDevice);
      } catch {}
    }

    if (typeof navigator !== 'undefined' && 'usb' in navigator && navigator.usb) {
      try {
        const devices = await navigator.usb.getDevices();
        if (devices && devices.length > 0) {
          const savedVid = Number(safeStorageGet('snapkiosk_usb_vid') || 0);
          const savedPid = Number(safeStorageGet('snapkiosk_usb_pid') || 0);
          const matched =
            devices.find(
              (d: any) =>
                savedVid && savedPid && d.vendorId === savedVid && d.productId === savedPid
            ) || devices[0];
          if (matched) {
            return await this.openAndClaimUsbDevice(matched);
          }
        }
      } catch {}
    }

    return false;
  }

  private async reconnectRememberedSerial(): Promise<boolean> {
    if (this.serialPort && this.serialPort.writable) return true;
    const nav = navigator as any;
    if (typeof navigator !== 'undefined' && 'serial' in navigator && nav.serial?.getPorts) {
      try {
        const ports = await nav.serial.getPorts();
        if (ports && ports.length > 0) {
          const port = ports[0];
          if (!port.writable) {
            await port.open({ baudRate: this.serialBaudRate });
          }
          this.serialPort = port;
          this.currentStatus = {
            isConnected: true,
            connectionType: 'serial',
            deviceName:
              safeStorageGet('snapkiosk_printer_name') ||
              `USB-Serial Printer (${this.serialBaudRate} baud)`,
            details: 'Remembered & Connected via USB Serial Port',
          };
          safeStorageSet('snapkiosk_printer_type', 'serial');
          this.notify();
          return true;
        }
      } catch {}
    }
    return false;
  }

  public subscribe(listener: (status: PrinterDeviceStatus) => void): () => void {
    this.listeners.push(listener);
    listener(this.currentStatus);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  private notify() {
    this.listeners.forEach((l) => l(this.currentStatus));
  }

  public getStatus(): PrinterDeviceStatus {
    return this.currentStatus;
  }

  public getNetworkSettings() {
    return {
      ip: this.networkIp,
      port: this.networkPort,
      baudRate: this.serialBaudRate,
    };
  }

  // 1. Virtual Simulator Mode
  public useVirtualPrinter() {
    this.disconnect();
    this.explicitVirtualMode = true;
    this.currentStatus = {
      isConnected: true,
      connectionType: 'virtual',
      deviceName: 'Virtual Thermal Printer (Simulator)',
    };
    safeStorageSet('snapkiosk_printer_type', 'virtual');
    safeStorageSet('snapkiosk_virtual_explicit', 'true');
    this.notify();
  }

  // 2. Universal System / OS Driver Mode (Works with ANY USB Cord or Wireless Printer in Windows/Mac/Android/iOS)
  public useSystemPrinter() {
    this.disconnect();
    this.explicitVirtualMode = false;
    safeStorageSet('snapkiosk_virtual_explicit', 'false');
    this.currentStatus = {
      isConnected: this.silentBridgeActive,
      connectionType: 'system',
      deviceName: this.silentBridgeActive
        ? `${this.silentBridgePrinterName || 'USB / System Printer'} (Auto-Print Ready)`
        : 'Universal USB / Wireless System Printer',
      details: 'Works with any USB cord, Wi-Fi, AirPrint, Mopria, Inkjet, Laser, or Thermal OS driver',
      ...(this.silentBridgeActive
        ? {}
        : {
            errorCategory: 'disconnected' as PrinterErrorCategory,
            error:
              'System printer selected — connect USB/Bluetooth hardware or run 1-Click Auto-Print Setup.',
          }),
    };
    safeStorageSet('snapkiosk_printer_type', 'system');
    this.notify();
    this.probeSilentBridge().catch(() => {});
  }

  // 3. Wireless Wi-Fi / LAN IP Printer Mode
  public connectNetworkPrinter(ip: string, port: number = 9100): boolean {
    const cleanIp = ip.trim() || '192.168.1.100';
    const cleanPort = Number(port) || 9100;
    this.disconnect();
    this.explicitVirtualMode = false;
    safeStorageSet('snapkiosk_virtual_explicit', 'false');
    this.networkIp = cleanIp;
    this.networkPort = cleanPort;

    safeStorageSet('snapkiosk_printer_ip', cleanIp);
    safeStorageSet('snapkiosk_printer_port', String(cleanPort));
    safeStorageSet('snapkiosk_printer_type', 'network');

    this.currentStatus = {
      isConnected: true,
      connectionType: 'network',
      deviceName: `Wireless IP Printer (${cleanIp}:${cleanPort})`,
      details: 'Wi-Fi / LAN Network Printer Ready',
    };
    this.notify();
    return true;
  }

  /**
   * Connects GATT server and resolves the optimal writable characteristic on a BluetoothDevice.
   * Used for initial pairing AND automatic silent background reconnection during 9–12h Galaxy Tab A11 shifts.
   */
  private async openBluetoothGattCharacteristic(
    device: BluetoothDevice
  ): Promise<BluetoothRemoteGATTCharacteristic | null> {
    if (!device.gatt) return null;
    const server = await device.gatt.connect();

    // Priority-ordered VOZY G80 (80mm), Xprinter XP-58IIB & ESC/POS writable GATT characteristic prefixes
    const preferredCharPrefixes = [
      '00002af1',      // Standard 0x18F0 Thermal Printer Write characteristic (VOZY G80 / Xprinter)
      '49535343-8841', // Microchip/ISSC Transparent UART RX Write characteristic (VOZY G80 / Xprinter 58iiB)
      '0000ff02',      // VOZY G80 / Xprinter / Zhuhai 0xFF00 Service Write characteristic
      '0000ffe1',      // HM-10 / JDY / VOZY G80 BLE Serial Write characteristic
      'bef8d6c9',      // ESC/POS BLE Printer Write characteristic
      '0000ae01',      // VOZY / 80mm BLE Printer Write characteristic
      '0000ae31',      // VOZY / Deli BLE Write characteristic
      '6e400002',      // Nordic UART RX Write characteristic
      '49535343-1e4d', // Secondary ISSC characteristic
    ];

    const candidates: { char: BluetoothRemoteGATTCharacteristic; score: number }[] = [];

    const services = await server.getPrimaryServices().catch(() => []);
    for (const service of services) {
      const characteristics = await service.getCharacteristics().catch(() => []);
      for (const char of characteristics) {
        if (char.properties.write || char.properties.writeWithoutResponse) {
          const uuidLower = (char.uuid || '').toLowerCase();
          const prefixIdx = preferredCharPrefixes.findIndex((p) => uuidLower.includes(p));
          let score = prefixIdx >= 0 ? (preferredCharPrefixes.length - prefixIdx) * 10 : 1;
          // Prefer characteristics supporting high-speed GATT Write-Without-Response so the stepper motor never pauses
          if (char.properties.writeWithoutResponse) {
            score += 5;
          }
          candidates.push({ char, score });
        }
      }
    }

    candidates.sort((a, b) => b.score - a.score);
    return candidates.length > 0 ? candidates[0].char : null;
  }

  /**
   * 12-Hour Continuous Bluetooth Keep-Alive & Auto-Reconnect Watchdog for Galaxy Tab A11:
   * - Attempts auto-reconnect on boot if Chrome Android has persistent Bluetooth permissions (`getDevices`).
   * - Periodically checks Bluetooth connection state every 45 seconds when idle and silently
   *   reconnects if the printer or Android Bluetooth stack dropped the idle link.
   */
  private setupBluetoothKeepAliveWatchdog() {
    this.reconnectRememberedBluetooth().catch(() => {});

    if (!this.btKeepAliveTimer && typeof window !== 'undefined') {
      this.btKeepAliveTimer = setInterval(async () => {
        if (this.isPrintingBusy || this.btReconnecting) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;

        await this.wakeAndReconnectRememberedPrinter().catch(() => {});
      }, 15000);
    }
  }

  private attachBluetoothDisconnectListener(device: BluetoothDevice) {
    const anyDev = device as any;
    if (anyDev.__jcvDisconnectBound) return;
    anyDev.__jcvDisconnectBound = true;

    device.addEventListener('gattserverdisconnected', async () => {
      // Clear active characteristic handle so next print knows to wake GATT,
      // but KEEP bluetoothDevice in memory and KEEP isConnected = true so locking the tablet never forgets the printer!
      this.bluetoothCharacteristic = null;
      const rememberedName =
        device.name || safeStorageGet('snapkiosk_printer_name') || 'VOZY G80 (Bluetooth)';

      this.currentStatus = {
        isConnected: true,
        connectionType: 'bluetooth',
        deviceName: rememberedName,
        details: 'Remembered printer • Auto-wakes on unlock or print',
      };
      this.notify();

      // Only attempt immediate reconnect if tablet screen is currently unlocked/visible
      if (typeof document === 'undefined' || document.visibilityState === 'visible') {
        const reconnected = await this.trySilentBluetoothReconnect(device);
        if (!reconnected) {
          this.currentStatus = {
            isConnected: false,
            connectionType: 'bluetooth',
            deviceName: rememberedName,
            errorCategory: 'disconnected',
            error: `Bluetooth link to ${rememberedName} dropped. Ensure the printer is powered ON and within range, then tap Check Connection.`,
            details: 'Disconnected — awaiting reconnection',
          };
          this.notify();
        }
      }
    });

    // If watchAdvertisements is supported, enable it so Chrome automatically wakes GATT when printer advertises
    if (typeof anyDev.watchAdvertisements === 'function') {
      try {
        anyDev.watchAdvertisements().catch(() => {});
        device.addEventListener('advertisementreceived', () => {
          if (!device.gatt?.connected && !this.btReconnecting) {
            this.trySilentBluetoothReconnect(device).catch(() => {});
          }
        });
      } catch {}
    }
  }

  public async trySilentBluetoothReconnect(device?: BluetoothDevice | null): Promise<boolean> {
    const targetDevice = device || this.bluetoothDevice;
    if (!targetDevice || this.btReconnecting) return false;
    this.btReconnecting = true;

    try {
      this.attachBluetoothDisconnectListener(targetDevice);
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          const writeChar = await this.openBluetoothGattCharacteristic(targetDevice);
          if (writeChar) {
            const devName =
              targetDevice.name ||
              safeStorageGet('snapkiosk_printer_name') ||
              'VOZY G80 (Bluetooth)';
            this.bluetoothDevice = targetDevice;
            this.bluetoothCharacteristic = writeChar;
            this.currentStatus = {
              isConnected: true,
              connectionType: 'bluetooth',
              deviceName: devName,
              details: 'Remembered & Connected • Auto-Wake Active',
            };
            safeStorageSet('snapkiosk_printer_type', 'bluetooth');
            safeStorageSet('snapkiosk_printer_name', devName);
            if (targetDevice.id) {
              safeStorageSet('snapkiosk_printer_id', targetDevice.id);
            }
            this.notify();
            return true;
          }
        } catch {
          await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        }
      }
      return false;
    } finally {
      this.btReconnecting = false;
    }
  }

  public openDeviceBluetoothSettings(): boolean {
    prepareForHardwarePickerDialog();
    try {
      if (typeof window !== 'undefined' && window.AndroidPrinter?.openBluetoothSettings) {
        window.AndroidPrinter.openBluetoothSettings();
        return true;
      }
      if (typeof navigator !== 'undefined' && typeof document !== 'undefined') {
        const ua = navigator.userAgent || '';
        const isAndroid = /Android/i.test(ua);
        const isIOS =
          /iPad|iPhone|iPod/i.test(ua) ||
          (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

        if (isAndroid) {
          const a = document.createElement('a');
          a.href = 'intent:#Intent;action=android.settings.BLUETOOTH_SETTINGS;end';
          a.style.display = 'none';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          return true;
        }
        if (isIOS) {
          const a = document.createElement('a');
          a.href = 'App-Prefs:root=Bluetooth';
          a.style.display = 'none';
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          return true;
        }
      }
    } catch {
      // Ignore navigation errors on restricted browsers
    }
    return false;
  }

  // 4. Wireless Bluetooth (Native Android Classic SPP + Web Bluetooth BLE)
  public async connectBluetooth(): Promise<boolean> {
    this.disconnect();
    this.explicitVirtualMode = false;
    safeStorageSet('snapkiosk_virtual_explicit', 'false');
    prepareForHardwarePickerDialog();

    try {
      // Check Native Android Bluetooth SPP Bridge first (for Android 7+ APK)
      if (typeof window !== 'undefined' && window.AndroidPrinter?.connectBluetooth) {
        try {
          const res = window.AndroidPrinter.connectBluetooth();
          if (res && res.startsWith('OK:')) {
            const devName = res.slice(3) || 'VOZY G80 (Bluetooth)';
            this.nativeBluetoothActive = true;
            this.currentStatus = {
              isConnected: true,
              connectionType: 'bluetooth',
              deviceName: devName,
              details: 'Connected via Native Android Bluetooth SPP (12h Keep-Alive)',
            };
            safeStorageSet('snapkiosk_printer_type', 'bluetooth');
            safeStorageSet('snapkiosk_printer_name', devName);
            this.notify();
            return true;
          } else {
            safeStorageSet('snapkiosk_printer_type', 'bluetooth');
            try {
              window.AndroidPrinter.openBluetoothSettings?.();
            } catch {}
            // If running inside Android APK WebView where navigator.bluetooth is not exposed,
            // guide the operator to pair the printer once in Android Settings -> Bluetooth
            if (typeof navigator === 'undefined' || !('bluetooth' in navigator) || !navigator.bluetooth) {
              this.currentStatus = {
                isConnected: false,
                connectionType: 'bluetooth',
                deviceName: 'Pair VOZY G80 in Bluetooth Settings',
                error:
                  'Bluetooth Settings opened — tap your printer (VOZY G80 / Gprinter) to pair (PIN 0000 or 1234), then switch back to this app and it will connect automatically!',
              };
              this.notify();
              return false;
            }
          }
        } catch {
          // Continue to Web Bluetooth
        }
      }

      if (typeof navigator === 'undefined' || !('bluetooth' in navigator) || !navigator.bluetooth) {
        this.openDeviceBluetoothSettings();
        this.currentStatus = {
          isConnected: false,
          connectionType: 'bluetooth',
          deviceName: 'Bluetooth Settings Opened — Pair Printer',
          error:
            'Opening Bluetooth Settings — pair or reconnect your thermal printer (VOZY G80 / PIN 0000 or 1234) in Bluetooth Settings, or use Chrome on Android / the Android .APK (v3.0) for direct Bluetooth printing.',
        };
        this.notify();
        return false;
      }

      try {
        const device = await navigator.bluetooth.requestDevice({
          acceptAllDevices: true,
          optionalServices: BLE_PRINTER_SERVICES,
        });

        if (!device.gatt) {
          throw new Error('Selected Bluetooth device does not expose GATT services.');
        }

        const writeChar = await this.openBluetoothGattCharacteristic(device);

        if (!writeChar) {
          throw new Error(
            'Could not find writable BLE characteristic. If this is a Bluetooth Classic printer, pair it in Bluetooth Settings and use the Android APK.'
          );
        }

        this.bluetoothDevice = device;
        this.bluetoothCharacteristic = writeChar;
        this.attachBluetoothDisconnectListener(device);

        const connectedName = device.name || 'VOZY G80 (Bluetooth)';
        this.currentStatus = {
          isConnected: true,
          connectionType: 'bluetooth',
          deviceName: connectedName,
          details: 'Remembered & Connected • Auto-Wake Active',
        };
        safeStorageSet('snapkiosk_printer_type', 'bluetooth');
        safeStorageSet('snapkiosk_printer_name', connectedName);
        if (device.id) {
          safeStorageSet('snapkiosk_printer_id', device.id);
        }
        this.notify();
        return true;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.currentStatus = {
          isConnected: false,
          connectionType: 'bluetooth',
          deviceName: 'Bluetooth Printer',
          error: msg,
        };
        this.notify();
        return false;
      }
    } finally {
      finishHardwarePickerDialog();
    }
  }

  /**
   * Scans ALL configurations, interfaces, and alternates on a WebUSB device
   * so ANY USB printer cord works regardless of which interface holds the OUT endpoint.
   */
  private async openAndClaimUsbDevice(device: USBDevice): Promise<boolean> {
    await device.open();

    if (!device.configuration) {
      const firstConfigVal = device.configurations?.[0]?.configurationValue ?? 1;
      await device.selectConfiguration(firstConfigVal);
    }

    const interfaces = (device.configuration?.interfaces || []) as any[];
    const candidates: { ifaceNum: number; altSetting: number; epNum: number }[] = [];

    // Pass 1: USB Printer Class (classCode === 7) with an OUT endpoint
    for (const iface of interfaces) {
      const alts: any[] = iface.alternates || (iface.alternate ? [iface.alternate] : []);
      for (const alt of alts) {
        if (alt.interfaceClass === 7) {
          const outEp = (alt.endpoints || []).find((ep: any) => ep.direction === 'out');
          if (outEp) {
            candidates.push({
              ifaceNum: iface.interfaceNumber,
              altSetting: alt.alternateSetting ?? 0,
              epNum: outEp.endpointNumber,
            });
          }
        }
      }
    }

    // Pass 2: Any interface with a bulk/interrupt OUT endpoint (Vendor-specific class 255, CDC-Data class 10, etc.)
    for (const iface of interfaces) {
      const alts: any[] = iface.alternates || (iface.alternate ? [iface.alternate] : []);
      for (const alt of alts) {
        if (alt.interfaceClass !== 7) {
          const outEp = (alt.endpoints || []).find((ep: any) => ep.direction === 'out');
          if (outEp) {
            candidates.push({
              ifaceNum: iface.interfaceNumber,
              altSetting: alt.alternateSetting ?? 0,
              epNum: outEp.endpointNumber,
            });
          }
        }
      }
    }

    if (candidates.length === 0) {
      throw new Error('No writable USB OUT endpoint found on this device.');
    }

    let chosenInterfaceNum: number | null = null;
    let chosenAlternateSetting: number = 0;
    let chosenOutEndpoint: number | null = null;
    let lastErr: unknown = null;

    for (const cand of candidates) {
      try {
        await device.claimInterface(cand.ifaceNum);
        if (cand.altSetting !== 0 && typeof device.selectAlternateInterface === 'function') {
          await device.selectAlternateInterface(cand.ifaceNum, cand.altSetting).catch(() => {});
        }
        chosenInterfaceNum = cand.ifaceNum;
        chosenAlternateSetting = cand.altSetting;
        chosenOutEndpoint = cand.epNum;
        break;
      } catch (err) {
        lastErr = err;
      }
    }

    if (chosenInterfaceNum === null || chosenOutEndpoint === null) {
      throw lastErr || new Error('Unable to claim USB interface.');
    }

    this.usbDevice = device;
    this.usbInterfaceNumber = chosenInterfaceNum;
    this.usbEndpointNumber = chosenOutEndpoint;

    const label =
      [device.manufacturerName, device.productName].filter(Boolean).join(' ') ||
      safeStorageGet('snapkiosk_printer_name') ||
      'VOZY G80 (USB Wired)';

    this.currentStatus = {
      isConnected: true,
      connectionType: 'usb',
      deviceName: label,
      details: `Remembered USB Printer • Interface #${chosenInterfaceNum} OUT #${chosenOutEndpoint}`,
    };
    safeStorageSet('snapkiosk_printer_type', 'usb');
    safeStorageSet('snapkiosk_printer_name', label);
    const anyUsb = device as any;
    if (anyUsb.vendorId) safeStorageSet('snapkiosk_usb_vid', String(anyUsb.vendorId));
    if (anyUsb.productId) safeStorageSet('snapkiosk_usb_pid', String(anyUsb.productId));
    this.notify();
    return true;
  }

  // 5. Connect via USB Cord (Native Android UsbManager -> WebUSB -> Web Serial -> System Driver Fallback)
  public async connectUSB(): Promise<boolean> {
    this.disconnect();
    this.explicitVirtualMode = false;
    safeStorageSet('snapkiosk_virtual_explicit', 'false');
    prepareForHardwarePickerDialog();

    try {
      // A. Check Native Android USB Host Bridge first (for Android 7+ APK with USB OTG cable)
      if (typeof window !== 'undefined' && window.AndroidPrinter?.connectUsb) {
        try {
          const res = window.AndroidPrinter.connectUsb();
          if (res && res.startsWith('OK:')) {
            const usbName = res.slice(3) || 'VOZY G80 (USB OTG)';
            this.nativeUsbActive = true;
            this.currentStatus = {
              isConnected: true,
              connectionType: 'usb',
              deviceName: usbName,
              details: 'Connected via Native Android USB OTG Host',
            };
            safeStorageSet('snapkiosk_printer_type', 'usb');
            safeStorageSet('snapkiosk_printer_name', usbName);
            this.notify();
            return true;
          } else if (res && (res.startsWith('PENDING:') || res.includes('tap Allow'))) {
            safeStorageSet('snapkiosk_printer_type', 'usb');
            this.currentStatus = {
              isConnected: false,
              connectionType: 'usb',
              deviceName: 'Tap "OK" / "Allow" on Android USB Popup',
              details: 'Waiting for Android USB OTG permission confirmation...',
              error: 'Please tap "OK" or "Allow" on the Android USB permission dialog on screen — it will connect automatically!',
            };
            this.notify();
            this.startAndroidUsbPermissionPolling();
            return false;
          } else if (res && res.startsWith('ERR:')) {
            this.currentStatus = {
              isConnected: false,
              connectionType: 'usb',
              deviceName: 'No USB Printer Detected on OTG Cord',
              error: `${res.replace(/^ERR:/, '')}. Check that your USB OTG adapter is firmly plugged into the tablet and the VOZY G80 printer is powered ON.`,
            };
            this.notify();
            return false;
          }
        } catch {
          // Fall through to WebUSB
        }
      }

      // B. Try WebUSB (shows ALL connected USB devices so any USB printer can be chosen)
      if (typeof navigator !== 'undefined' && 'usb' in navigator && navigator.usb) {
        try {
          const device = await navigator.usb.requestDevice({ filters: [] });
          return await this.openAndClaimUsbDevice(device);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          // If Windows/Mac OS driver locked the USB interface ("Access denied" or "Unable to claim interface"),
          // automatically switch to System OS USB Driver / Silent Bridge so it still prints!
          if (
            msg.toLowerCase().includes('access denied') ||
            msg.toLowerCase().includes('claiminterface') ||
            msg.toLowerCase().includes('unable to claim')
          ) {
            await this.probeSilentBridge();
            this.currentStatus = {
              isConnected: true,
              connectionType: 'system',
              deviceName: this.silentBridgePrinterName
                ? `${this.silentBridgePrinterName} (Auto-Print Ready)`
                : 'USB Printer (OS Driver Connected)',
              details: this.silentBridgeActive
                ? 'Silent Direct Spooler Active — Prints automatically with no pop-up window'
                : 'OS driver is managing this USB cable — routed through System Print Spooler.',
            };
            safeStorageSet('snapkiosk_printer_type', 'system');
            this.notify();
            return true;
          }

          this.currentStatus = {
            isConnected: false,
            connectionType: 'usb',
            deviceName: 'USB Printer',
            error: msg,
          };
          this.notify();
          return false;
        }
      }

      // C. If WebUSB is not available in this browser, try Web Serial (USB COM port)
      if (typeof navigator !== 'undefined' && 'serial' in navigator) {
        return await this.connectSerial(this.serialBaudRate);
      }

      this.currentStatus = {
        isConnected: false,
        connectionType: 'usb',
        deviceName: 'Direct USB Unavailable in This View',
        error:
          'Direct WebUSB is not available in this view. Open the app directly in Chrome or install the Android .APK for direct USB OTG & Bluetooth printing.',
      };
      this.notify();
      return false;
    } finally {
      finishHardwarePickerDialog();
    }
  }

  // 6. Connect via USB-Serial Cord (Web Serial API for CH340, CP210x, PL2303, FTDI USB printers)
  public async connectSerial(baudRate: number = 9600): Promise<boolean> {
    this.disconnect();
    this.serialBaudRate = Number(baudRate) || 9600;
    safeStorageSet('snapkiosk_printer_baud', String(this.serialBaudRate));
    prepareForHardwarePickerDialog();

    try {
      const nav = navigator as any;
      if (typeof navigator === 'undefined' || !('serial' in navigator) || !nav.serial) {
        this.currentStatus = {
          isConnected: false,
          connectionType: 'serial',
          deviceName: 'Web Serial Not Supported',
          error:
            'Web Serial is only available in desktop Chrome/Edge. Use "USB Cord (Direct)" or "Universal USB / Wireless System Printer".',
        };
        this.notify();
        return false;
      }

      try {
        const port = await nav.serial.requestPort();
        await port.open({ baudRate: this.serialBaudRate });
        this.serialPort = port;

        this.currentStatus = {
          isConnected: true,
          connectionType: 'serial',
          deviceName: `USB-Serial Printer (${this.serialBaudRate} baud)`,
          details: 'Connected via USB COM / Serial Port',
        };
        safeStorageSet('snapkiosk_printer_type', 'serial');
        this.notify();
        return true;
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.currentStatus = {
          isConnected: false,
          connectionType: 'serial',
          deviceName: 'USB-Serial Printer',
          error: msg,
        };
        this.notify();
        return false;
      }
    } finally {
      finishHardwarePickerDialog();
    }
  }

  public disconnect() {
    this.nativeUsbActive = false;
    this.nativeBluetoothActive = false;

    if (this.bluetoothDevice && this.bluetoothDevice.gatt?.connected) {
      this.bluetoothDevice.gatt.disconnect();
    }
    this.bluetoothDevice = null;
    this.bluetoothCharacteristic = null;

    if (this.usbDevice) {
      this.usbDevice.close().catch(() => {});
      this.usbDevice = null;
      this.usbInterfaceNumber = null;
      this.usbEndpointNumber = null;
    }

    if (this.serialPort) {
      try {
        this.serialPort.close().catch(() => {});
      } catch {}
      this.serialPort = null;
    }
  }

  /**
   * Sends a single copy to the Local Windows Silent Print Bridge (http://127.0.0.1:19100)
   * using CORS-safelisted text/plain POST (avoids OPTIONS preflight blocks on HTTPS origins)
   * with a no-cors fallback for Brave Shields / Private Network Access.
   */
  private async sendSingleCopyViaSilentBridge(imgDataUrl: string): Promise<boolean> {
    if (typeof window === 'undefined') return false;

    const payload = JSON.stringify({ imageDataUrl: imgDataUrl, copies: 1 });
    const endpoints = ['http://127.0.0.1:19100/print', 'http://localhost:19100/print'];

    // 1. CORS-safelisted Simple Request (text/plain avoids OPTIONS preflight)
    for (const url of endpoints) {
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 6000);
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
          body: payload,
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (res.ok) {
          this.silentBridgeActive = true;
          return true;
        }
      } catch {
        // Fall through to no-cors simple POST
      }

      // 2. no-cors simple POST (resolves to opaque response if local bridge is listening on 19100;
      //    throws TypeError: Failed to fetch if port 19100 is closed)
      try {
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), 6000);
        const res = await fetch(url, {
          method: 'POST',
          mode: 'no-cors',
          headers: { 'Content-Type': 'text/plain;charset=UTF-8' },
          body: payload,
          signal: controller.signal,
        });
        clearTimeout(timeoutId);
        if (res && (res.ok || res.type === 'opaque')) {
          this.silentBridgeActive = true;
          return true;
        }
      } catch {
        // Try next endpoint
      }
    }

    return false;
  }

  /**
   * Prints exact number of copies silently via the Local Windows Silent Print Bridge (http://127.0.0.1:19100).
   * Dispatches each copy sequentially so Windows Print Spooler and Epson/POS auto-cutters
   * print and cut every single copy without hitting the 297mm driver page height limit after 2 copies.
   */
  private async tryPrintViaSilentBridge(
    imgDataUrl: string,
    copies: number = 1,
    onProgress?: (percent: number, statusText: string) => void
  ): Promise<boolean> {
    const totalCopies = Math.max(1, Math.min(50, Math.round(Number(copies) || 1)));

    for (let c = 0; c < totalCopies; c++) {
      if (totalCopies > 1) {
        const pct = 45 + Math.round((c / totalCopies) * 50);
        onProgress?.(pct, `Printing copy ${c + 1} of ${totalCopies}...`);
      }

      let ok = await this.sendSingleCopyViaSilentBridge(imgDataUrl);
      if (!ok) {
        if (c === 0) {
          return false;
        }
        // If a subsequent copy (>1) was busy in the spooler, pause briefly and retry once
        await new Promise((r) => setTimeout(r, 700));
        ok = await this.sendSingleCopyViaSilentBridge(imgDataUrl);
      }

      if (c < totalCopies - 1) {
        // Allow spooler & thermal auto-cutter to process each copy cleanly
        await new Promise((r) => setTimeout(r, 750));
      }
    }

    return true;
  }

  /**
   * Continuous zero-delay packet pacer:
   * Never inserts artificial setTimeout pauses during raster streaming so the printer's hardware buffer
   * stays 100% full and the stepper motor runs continuously without stopping from top to bottom.
   */
  private async paceContinuousPacket(_packetIndex: number, _isUsb: boolean = false): Promise<void> {
    return;
  }

  /**
   * Writes a buffer to a Web Bluetooth GATT characteristic using fast writeValueWithoutResponse
   * when supported, starting at the maximum BLE 4.2/5.0 MTU (512B -> 244B -> 144B -> 72B -> 20B)
   * with zero artificial delays so the thermal stepper motor never pauses mid-print.
   */
  private bleMaxChunkBytes: number = 512;

  private async writeBleChunkSafe(
    char: BluetoothRemoteGATTCharacteristic,
    chunk: Uint8Array
  ): Promise<void> {
    const canWriteNoResp = Boolean(char.properties.writeWithoutResponse);
    const canWriteWithResp = Boolean(char.properties.write);
    const anyChar = char as unknown as {
      writeValueWithoutResponse?: (value: BufferSource) => Promise<void>;
      writeValueWithResponse?: (value: BufferSource) => Promise<void>;
      writeValue: (value: BufferSource) => Promise<void>;
    };

    const writeRaw = async (slice: Uint8Array) => {
      if (canWriteNoResp && typeof anyChar.writeValueWithoutResponse === 'function') {
        await anyChar.writeValueWithoutResponse(slice as unknown as BufferSource);
      } else if (canWriteWithResp && typeof anyChar.writeValueWithResponse === 'function') {
        await anyChar.writeValueWithResponse(slice as unknown as BufferSource);
      } else {
        await anyChar.writeValue(slice as unknown as BufferSource);
      }
    };

    // Row-aligned MTU candidates (504 = 7*72, 240 = 5*48, 216 = 3*72, 144 = 2*72 = 3*48, 72, 48, 20)
    const stepCandidates = [504, 244, 216, 180, 144, 96, 72, 48, 20];

    let offset = 0;
    let mtuLocked = false;
    let queueRetryCount = 0;

    while (offset < chunk.length) {
      const len = Math.min(this.bleMaxChunkBytes, chunk.length - offset);
      const subSlice = chunk.subarray(offset, offset + len);
      try {
        await writeRaw(subSlice);
        mtuLocked = true;
        queueRetryCount = 0;
        offset += len;
      } catch {
        if (mtuLocked && queueRetryCount < 6) {
          // Transient BLE controller HCI queue full — wait 4ms for queue to drain without shrinking MTU to 20B!
          queueRetryCount++;
          await new Promise((r) => setTimeout(r, 4 * queueRetryCount));
          continue;
        }
        // Step down MTU ceiling only if the initial packet size exceeded the link MTU
        const nextSmaller = stepCandidates.find((s) => s < len) ?? 20;
        this.bleMaxChunkBytes = nextSmaller;
        queueRetryCount = 0;
        if (len <= 20) {
          await new Promise((r) => setTimeout(r, 8));
          await writeRaw(subSlice);
          offset += len;
        }
      }
    }
  }

  /**
   * Prints any canvas silently without EVER opening the browser's native window.print() dialog popup
   * or the Android "Select a printer / Letter 1/2 2/2" PrintManager dialog.
   * Checks Native Android USB OTG & Bluetooth SPP, already-authorized WebUSB / WebSerial hardware,
   * and the Local Silent Print Bridge (http://127.0.0.1:19100).
   */
  public async printViaSystemDriver(
    sourceCanvas: HTMLCanvasElement,
    _paperWidthMm: 58 | 80 = 80,
    copies: number = 1,
    onProgress?: (percent: number, statusText: string) => void,
    escposBytes?: Uint8Array,
    commandBands?: Uint8Array[]
  ): Promise<{ success: boolean; error?: string }> {
    const totalCopies = Math.max(1, Math.min(50, Math.round(Number(copies) || 1)));
    onProgress?.(
      40,
      totalCopies > 1
        ? `Preparing ${totalCopies} copies for continuous silent print...`
        : 'Preparing continuous high-speed print...'
    );
    const imgDataUrl = sourceCanvas.toDataURL('image/png');

    // Clean up any legacy hidden print iframe if present
    if (typeof document !== 'undefined') {
      const legacyFrame = document.getElementById('jcv-hidden-print-frame');
      if (legacyFrame && legacyFrame.parentNode) {
        legacyFrame.parentNode.removeChild(legacyFrame);
      }
    }

    // 1. If running inside the Android APK with Native USB OTG or Bluetooth SPP bridge
    // (NEVER call window.AndroidPrinter.printSystemImage because that opens Android's "Select a printer / Letter 1/2 2/2" screen!)
    if (typeof window !== 'undefined' && window.AndroidPrinter && (escposBytes || commandBands)) {
      const fullStream =
        escposBytes || (commandBands ? this.concatUint8Arrays(commandBands) : new Uint8Array(0));
      const usbRowAlignedChunks = commandBands
        ? this.buildPacedPackets(commandBands, 15552)
        : this.sliceBufferChunks(fullStream, 15552);
      const fullBase64 = uint8ToBase64(fullStream);

      // 1A. Try Native Android USB OTG first
      if (window.AndroidPrinter.printUsbBase64 && window.AndroidPrinter.hasUsbPrinter?.()) {
        try {
          for (let c = 0; c < totalCopies; c++) {
            onProgress?.(
              50 + Math.round((c / totalCopies) * 45),
              totalCopies > 1 ? `Printing copy ${c + 1} of ${totalCopies}...` : 'Printing continuously via USB...'
            );
            for (let b = 0; b < usbRowAlignedChunks.length; b++) {
              const res = window.AndroidPrinter.printUsbBase64(uint8ToBase64(usbRowAlignedChunks[b]));
              if (!res || !res.startsWith('OK')) throw new Error(res || 'USB transfer not ready');
            }
            if (c < totalCopies - 1) await new Promise((r) => setTimeout(r, 700));
          }
          onProgress?.(100, `Printed ${totalCopies} ${totalCopies === 1 ? 'copy' : 'copies'}!`);
          return { success: true };
        } catch {
          // Fall through to Native Android Bluetooth SPP
        }
      }

      // 1B. Try Native Android Bluetooth SPP in ONE single uninterrupted native write call per copy
      if (window.AndroidPrinter.printBluetoothBase64) {
        try {
          for (let c = 0; c < totalCopies; c++) {
            onProgress?.(
              50 + Math.round((c / totalCopies) * 45),
              totalCopies > 1 ? `Printing copy ${c + 1} of ${totalCopies}...` : 'Printing continuously via Bluetooth...'
            );
            const res = window.AndroidPrinter.printBluetoothBase64(fullBase64);
            if (!res || !res.startsWith('OK')) throw new Error(res || 'Bluetooth transfer not ready');
            if (c < totalCopies - 1) await new Promise((r) => setTimeout(r, 700));
          }
          onProgress?.(100, `Printed ${totalCopies} ${totalCopies === 1 ? 'copy' : 'copies'}!`);
          return { success: true };
        } catch {
          // Fall through
        }
      }
    }

    // 2. Try silent direct WebUSB if an authorized USB printer is available — stream in row-aligned 15.5KB bulk chunks with 0ms pause
    if ((escposBytes || commandBands) && typeof navigator !== 'undefined' && 'usb' in navigator && navigator.usb) {
      try {
        if (!this.usbDevice || this.usbEndpointNumber === null) {
          const devices = await navigator.usb.getDevices();
          if (devices && devices.length > 0) {
            await this.openAndClaimUsbDevice(devices[0]).catch(() => false);
          }
        }
        if (this.usbDevice && this.usbEndpointNumber !== null) {
          const fullStream =
            escposBytes || (commandBands ? this.concatUint8Arrays(commandBands) : new Uint8Array(0));
          const bulkChunks = commandBands
            ? this.buildPacedPackets(commandBands, 15552)
            : this.sliceBufferChunks(fullStream, 15552);
          for (let c = 0; c < totalCopies; c++) {
            const copyLabel = totalCopies > 1 ? ` (Copy ${c + 1}/${totalCopies})` : '';
            onProgress?.(
              50 + Math.round((c / totalCopies) * 45),
              `Printing continuously to USB printer${copyLabel}...`
            );
            for (let b = 0; b < bulkChunks.length; b++) {
              await this.usbDevice.transferOut(
                this.usbEndpointNumber,
                bulkChunks[b] as unknown as BufferSource
              );
            }
            soundEffects.playPaperCut();
            if (c < totalCopies - 1) {
              await new Promise((r) => setTimeout(r, 700));
            }
          }
          onProgress?.(100, `Printed ${totalCopies} ${totalCopies === 1 ? 'copy' : 'copies'} via USB!`);
          return { success: true };
        }
      } catch {
        // Fall through to Silent Bridge
      }
    }

    // 3. Try Local Silent Print Spooler Bridge (http://127.0.0.1:19100) for 100% zero-popup OS printing
    const printedSilently = await this.tryPrintViaSilentBridge(imgDataUrl, totalCopies, onProgress);
    if (printedSilently) {
      onProgress?.(
        100,
        totalCopies > 1
          ? `Printed ${totalCopies} copies automatically!`
          : 'Printed automatically via Silent Spooler!'
      );
      return { success: true };
    }

    // 4. No physical USB, Bluetooth, or Silent Print Bridge connected — report disconnected so Printer Settings modal appears
    return {
      success: false,
      error:
        'No thermal printer connected. Connect your printer via Bluetooth or USB cord in Printer Settings below, then tap Reprint Photo Now.',
    };
  }

  /**
   * Analyzes continuous-tone image luminance (excluding pure black line-art <= 20 and pure white margins >= 246)
   * to detect under-exposed (overly dark) or over-exposed (washed-out) photos and compute adaptive gamma & black/white points.
   */
  public analyzeThermalImageExposure(grayValues: Float32Array | Uint8ClampedArray): {
    meanBrightness: number;
    shadowP10: number;
    highlightP90: number;
    dynamicRange: number;
    autoGammaFactor: number;
    exposureState: 'underexposed' | 'balanced' | 'overexposed';
  } {
    const hist = new Uint32Array(256);
    let sum = 0;
    let count = 0;

    for (let i = 0; i < grayValues.length; i++) {
      const v = Math.max(0, Math.min(255, Math.round(grayValues[i])));
      // Exclude pure black frame borders/typography and pure white paper margins
      if (v <= 20 || v >= 246) continue;
      hist[v]++;
      sum += v;
      count++;
    }

    if (count < 32) {
      return {
        meanBrightness: 136,
        shadowP10: 36,
        highlightP90: 224,
        dynamicRange: 188,
        autoGammaFactor: 1.0,
        exposureState: 'balanced',
      };
    }

    const meanBrightness = sum / count;
    let shadowP10 = 32;
    let highlightP90 = 228;
    const lowTarget = count * 0.1;
    const highTarget = count * 0.9;

    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= lowTarget) {
        shadowP10 = v;
        break;
      }
    }

    acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= highTarget) {
        highlightP90 = v;
        break;
      }
    }

    const dynamicRange = Math.max(40, highlightP90 - shadowP10);

    // If photo is too dark (mean < 118), lower gamma (< 1.0) to lift shadows and prevent overly dark prints.
    // If photo is too bright/washed-out (mean > 168), raise gamma (> 1.0) to deepen midtones and prevent washed-out prints.
    let autoGammaFactor = 1.0;
    let exposureState: 'underexposed' | 'balanced' | 'overexposed' = 'balanced';

    if (meanBrightness < 118) {
      exposureState = 'underexposed';
      autoGammaFactor = Math.max(0.78, 1.0 - ((118 - meanBrightness) / 118) * 0.24);
    } else if (meanBrightness > 168) {
      exposureState = 'overexposed';
      autoGammaFactor = Math.min(1.26, 1.0 + ((meanBrightness - 168) / 87) * 0.28);
    }

    return {
      meanBrightness: Math.round(meanBrightness),
      shadowP10,
      highlightP90,
      dynamicRange,
      autoGammaFactor,
      exposureState,
    };
  }

  /**
   * Maps input image brightness [0..255] to the physical thermal print head's energy response curve:
   * - Accounts for thermal paper activation threshold (E_min) so light faces/highlights never print washed-out.
   * - Applies Inverse Print Head Dot-Gain Gamma Correction (gamma_eff) + S-curve midtone contrast preservation.
   * - Enforces a maximum continuous halftone energy ceiling (E_max = 78%..88%) so dark hair and shadows never
   *   overheat the 203 DPI heating elements or fuse into solid black bands.
   */
  public computePrintHeadEnergyProfile(
    config?: Partial<ThermalPrinterConfig>,
    exposure?: {
      meanBrightness: number;
      shadowP10: number;
      highlightP90: number;
      dynamicRange: number;
      autoGammaFactor: number;
      exposureState: 'underexposed' | 'balanced' | 'overexposed';
    },
    contrastMultiplier: number = 1.0,
    brightnessDelta: number = 0
  ): {
    effectiveGamma: number;
    minActivationEnergyPct: number;
    maxSaturationEnergyPct: number;
    heatingDots: number;
    heatingTimeUs: number;
    heatingIntervalUs: number;
    exposureState: 'underexposed' | 'balanced' | 'overexposed';
    energyLut: Uint8ClampedArray;
  } {
    const baseGamma = Math.max(0.40, Math.min(1.60, Number(config?.gamma ?? 0.68)));
    const rawDarkness = config?.printDarkness ?? 38;
    const density = config?.density || 'normal';
    const densityOffset = density === 'light' ? -6 : density === 'dark' ? 8 : 0;
    const effectiveDarkness = Math.max(5, Math.min(100, rawDarkness + densityOffset));

    // Darkness delta: negative = lighter print (< 42), positive = darker print (> 42)
    const darknessDelta = (effectiveDarkness - 42) / 58; // -0.64 to +1.0

    // Combine base gamma, darkness/density adjustment, brightnessDelta, and auto-exposure factor
    const darknessGammaMultiplier =
      darknessDelta < 0
        ? Math.max(0.72, 1.0 + darknessDelta * 0.34)
        : Math.min(1.42, 1.0 + darknessDelta * 0.42);
    const brightnessGammaMultiplier = Math.max(
      0.78,
      Math.min(1.25, 1.0 - (brightnessDelta / 100) * 0.25)
    );
    const autoFactor = exposure?.autoGammaFactor ?? 1.0;

    const effectiveGamma = Math.max(
      0.42,
      Math.min(
        1.55,
        Number(
          (baseGamma * darknessGammaMultiplier * brightnessGammaMultiplier * autoFactor).toFixed(2)
        )
      )
    );

    // Physical print head energy limits:
    // - minActivationEnergyPct (E_min): minimum halftone dot density for subtle highlights (prevents washed-out faces)
    // - maxSaturationEnergyPct (E_max): capped at 68..78% so dark shadows never overheat the 203 DPI printhead thermistor
    //   into mid-print thermal protection cooldown pauses (75% halftone dots already fuse to rich optical black on thermal paper).
    const minActivationEnergyPct = Math.max(
      4,
      Math.min(14, Math.round(7 + darknessDelta * 4))
    );
    const maxSaturationEnergyPct = Math.max(
      68,
      Math.min(78, Math.round(74 + darknessDelta * 5))
    );

    // Convert energy percentages [E_min..E_max] into target luminance bounds [shadowFloorLum..highlightCeilingLum]
    // Note: in thermal printing, 0 luminance = 100% thermal energy (black), 255 luminance = 0% energy (white paper)
    const shadowFloorLum = Math.round(255 * (1 - maxSaturationEnergyPct / 100)); // ~36..52
    const highlightCeilingLum = Math.round(255 * (1 - minActivationEnergyPct / 100)); // ~232..244

    // Soft dynamic range normalization anchors from image exposure histogram (prevents washed-out flat photos)
    const p10 = exposure?.shadowP10 ?? 32;
    const p90 = exposure?.highlightP90 ?? 228;
    const blackPoint = Math.max(18, Math.min(48, Math.round(20 + (p10 - 24) * 0.35)));
    const whitePoint = Math.max(210, Math.min(246, Math.round(244 - Math.max(0, 232 - p90) * 0.35)));
    const rangeSpan = Math.max(120, whitePoint - blackPoint);

    // Midtone S-curve strength (prevents washed-out midtones while keeping shadows open)
    const sCurveWeight = Math.max(0.12, Math.min(0.45, 0.22 * contrastMultiplier));

    const energyLut = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) {
      // Preserve razor-sharp pure black frame typography/borders (<= 20) and pure white paper background (>= 247)
      if (v <= 20) {
        energyLut[v] = 0;
        continue;
      }
      if (v >= 247) {
        energyLut[v] = 255;
        continue;
      }

      // 1. Normalize input brightness within the active tonal range
      const norm = Math.max(0, Math.min(1, (v - blackPoint) / rangeSpan));

      // 2. Apply Inverse Print Head Gamma Correction: I_gamma = norm ^ effectiveGamma
      const gammaMapped = Math.pow(norm, effectiveGamma);

      // 3. Blend with smooth Hermite S-Curve (3t^2 - 2t^3) so midtones never look flat or washed out
      const sCurve = gammaMapped * gammaMapped * (3 - 2 * gammaMapped);
      let blendedBrightness = gammaMapped * (1 - sCurveWeight) + sCurve * sCurveWeight;

      // Apply user contrast multiplier around mid-gray (0.5) if adjusted in Preview Modal
      if (Math.abs(contrastMultiplier - 1.0) > 0.02) {
        blendedBrightness = Math.max(
          0,
          Math.min(1, (blendedBrightness - 0.5) * contrastMultiplier + 0.5)
        );
      }

      // 4. Map desired optical darkness (1 - blendedBrightness) into physical print head energy window [E_min..E_max]
      if (blendedBrightness >= 0.965) {
        // Smooth roll-off to pure paper white for near-white backgrounds
        const t = (blendedBrightness - 0.965) / 0.035;
        energyLut[v] = Math.round(highlightCeilingLum + t * (255 - highlightCeilingLum));
      } else {
        const scaled = blendedBrightness / 0.965;
        const targetLum =
          shadowFloorLum + scaled * (highlightCeilingLum - shadowFloorLum);
        energyLut[v] = Math.max(
          shadowFloorLum,
          Math.min(highlightCeilingLum, Math.round(targetLum))
        );
      }
    }

    // Physical ESC/POS printhead strobe parameters (heating dots = 15 -> 128 dots/strobe, heating time in 10us, interval in 10us)
    const heatingDots = density === 'light' ? 11 : 15;
    const heatingTimeUs = Math.max(
      45,
      Math.min(75, Math.round(58 + darknessDelta * 14))
    );
    const heatingIntervalUs = 2;

    return {
      effectiveGamma,
      minActivationEnergyPct,
      maxSaturationEnergyPct,
      heatingDots,
      heatingTimeUs,
      heatingIntervalUs,
      exposureState: exposure?.exposureState || 'balanced',
      energyLut,
    };
  }

  /**
   * Canonical Floyd-Steinberg Error-Diffusion Dithering Algorithm:
   * Distributes 100% (16/16) of the binary quantization error to neighboring pixels using the
   * classic Floyd-Steinberg kernel:
   *   - Forward neighbor (x + stepX, y):            7/16 (43.75%)
   *   - Bottom-backward neighbor (x - stepX, y + 1): 3/16 (18.75%)
   *   - Bottom-center neighbor (x, y + 1):           5/16 (31.25%)
   *   - Bottom-forward neighbor (x + stepX, y + 1):  1/16 ( 6.25%)
   * Uses serpentine (boustrophedon) alternating row scans and pre-threshold clamping [0..255]
   * to eliminate directional worm artifacts and edge-overshoot halos while representing continuous
   * shades and facial gradients accurately with binary thermal dots.
   */
  public applyFloydSteinbergDithering(
    gray: Float32Array,
    width: number,
    height: number,
    serpentine: boolean = true
  ): Uint8Array {
    const mono = new Uint8Array(width * height);

    for (let y = 0; y < height; y++) {
      const reverse = serpentine && (y & 1) === 1;
      const startX = reverse ? width - 1 : 0;
      const endX = reverse ? -1 : width;
      const stepX = reverse ? -1 : 1;
      const rowOffset = y * width;
      const nextRowOffset = (y + 1) * width;
      const hasNextRow = y + 1 < height;

      for (let x = startX; x !== endX; x += stepX) {
        const idx = rowOffset + x;
        // Clamp accumulated luminance to [0, 255] to prevent error-overshoot blooming at high-contrast edges
        const oldPixel = Math.max(0, Math.min(255, gray[idx]));
        const newPixel = oldPixel < 128 ? 0 : 255;
        mono[idx] = newPixel === 0 ? 1 : 0;

        const quantError = oldPixel - newPixel;
        if (quantError === 0) continue;

        const nextX = x + stepX;
        const prevX = x - stepX;

        // 1. Forward neighbor: 7/16 of quantization error
        if (nextX >= 0 && nextX < width) {
          gray[rowOffset + nextX] += quantError * (7 / 16);
        }

        // 2. Next row neighbors: 3/16 (bottom-back), 5/16 (bottom-center), 1/16 (bottom-forward)
        if (hasNextRow) {
          if (prevX >= 0 && prevX < width) {
            gray[nextRowOffset + prevX] += quantError * (3 / 16);
          }
          gray[nextRowOffset + x] += quantError * (5 / 16);
          if (nextX >= 0 && nextX < width) {
            gray[nextRowOffset + nextX] += quantError * (1 / 16);
          }
        }
      }
    }

    return mono;
  }

  /**
   * 2D Box-Filter Area-Averaging Downsampler + Physical Thermal Print Head Gamma & Energy Mapping
   * + Canonical Serpentine Floyd-Steinberg Dithering (7/16, 3/16, 5/16, 1/16).
   * - Eliminates 25:12 bilinear downscaling beat lines when resizing 768x1152 photostrips to 384x576.
   * - Maps input brightness to physical thermal print head energy levels via `computePrintHeadEnergyProfile`
   *   so prints are never washed-out or overly dark.
   * - Applies 100% error-conserving Floyd-Steinberg dithering to render smooth shades and gradients with binary dots.
   * - Pads height to a multiple of 24 so both 8-row GS v 0 micro-bands and 24-dot ESC * 33 column bands align cleanly.
   */
  public generateDitheredRaster(
    sourceCanvas: HTMLCanvasElement,
    targetWidth: number,
    contrastMultiplier: number = 1.0,
    brightnessDelta: number = 0,
    printerConfig?: Partial<ThermalPrinterConfig>
  ): {
    bitmap: Uint8Array;
    width: number;
    height: number;
    previewDataUrl: string;
    energyProfile: {
      effectiveGamma: number;
      minActivationEnergyPct: number;
      maxSaturationEnergyPct: number;
      exposureState: 'underexposed' | 'balanced' | 'overexposed';
    };
  } {
    const srcW = Math.max(1, sourceCanvas.width);
    const srcH = Math.max(1, sourceCanvas.height);
    const ratio = srcH / srcW;
    const width = targetWidth;
    const rawTargetHeight = Math.max(1, Math.round(width * ratio));
    let height = rawTargetHeight;
    if (height % 24 !== 0) {
      height += 24 - (height % 24);
    }

    const srcCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
    const gray = new Float32Array(width * height);
    gray.fill(255);

    if (srcCtx) {
      const srcData = srcCtx.getImageData(0, 0, srcW, srcH).data;
      const scaleX = srcW / width;
      const scaleY = srcH / rawTargetHeight;

      for (let y = 0; y < rawTargetHeight; y++) {
        const sy0 = y * scaleY;
        const sy1 = (y + 1) * scaleY;
        const iy0 = Math.floor(sy0);
        const iy1 = Math.min(srcH - 1, Math.floor(sy1));

        for (let x = 0; x < width; x++) {
          const sx0 = x * scaleX;
          const sx1 = (x + 1) * scaleX;
          const ix0 = Math.floor(sx0);
          const ix1 = Math.min(srcW - 1, Math.floor(sx1));

          // Exact 2D box-filter area average over source pixels [sx0..sx1, sy0..sy1]
          let sumLum = 0;
          let totalWeight = 0;

          for (let sy = iy0; sy <= iy1; sy++) {
            const wy = Math.min(sy + 1, sy1) - Math.max(sy, sy0);
            if (wy <= 0) continue;
            const srcRowOffset = sy * srcW;
            for (let sx = ix0; sx <= ix1; sx++) {
              const wx = Math.min(sx + 1, sx1) - Math.max(sx, sx0);
              if (wx <= 0) continue;
              const weight = wx * wy;
              const pIdx = (srcRowOffset + sx) * 4;
              const lum =
                0.299 * srcData[pIdx] +
                0.587 * srcData[pIdx + 1] +
                0.114 * srcData[pIdx + 2];
              sumLum += lum * weight;
              totalWeight += weight;
            }
          }

          gray[y * width + x] = totalWeight > 0 ? sumLum / totalWeight : 255;
        }
      }
    }

    // Analyze continuous-tone exposure & map input brightness to physical print head energy levels via Gamma LUT
    const exposure = this.analyzeThermalImageExposure(gray);
    const energyProfile = this.computePrintHeadEnergyProfile(
      printerConfig,
      exposure,
      contrastMultiplier,
      brightnessDelta
    );
    const energyLut = energyProfile.energyLut;

    for (let i = 0; i < width * rawTargetHeight; i++) {
      const rawLum = Math.max(0, Math.min(255, Math.round(gray[i])));
      gray[i] = energyLut[rawLum];
    }

    // Apply 100%-conserved Serpentine Floyd-Steinberg Dithering (7/16, 3/16, 5/16, 1/16)
    const mono = this.applyFloydSteinbergDithering(gray, width, height, true);

    const previewCanvas = document.createElement('canvas');
    previewCanvas.width = width;
    previewCanvas.height = height;
    const pCtx = previewCanvas.getContext('2d')!;
    const pImgData = pCtx.createImageData(width, height);
    for (let i = 0; i < mono.length; i++) {
      const pIdx = i * 4;
      const isBlack = mono[i] === 1;
      const val = isBlack ? 22 : 248;
      pImgData.data[pIdx] = val;
      pImgData.data[pIdx + 1] = isBlack ? 24 : 246;
      pImgData.data[pIdx + 2] = isBlack ? 28 : 242;
      pImgData.data[pIdx + 3] = 255;
    }
    pCtx.putImageData(pImgData, 0, 0);

    return {
      bitmap: mono,
      width,
      height,
      previewDataUrl: previewCanvas.toDataURL('image/png'),
      energyProfile: {
        effectiveGamma: energyProfile.effectiveGamma,
        minActivationEnergyPct: energyProfile.minActivationEnergyPct,
        maxSaturationEnergyPct: energyProfile.maxSaturationEnergyPct,
        exposureState: energyProfile.exposureState,
      },
    };
  }

  /**
   * Builds atomic ESC/POS command bands for KPrinter_461a (MP58-09 58mm) and universal 58mm/80mm printers:
   * - Mode 1 ('gs_v_0', default): Continuous Seamless GS v 0 stream with zero line-spacing (`ESC 3 0`),
   *   high-speed single-strobe printhead heating (`ESC 7 11 70 2`), and row-aligned packet pacing
   *   so the stepper motor feeds at constant speed from top to bottom with zero lines in photos.
   * - Mode 2 ('gs_v_0_banded'): 8-row GS v 0 micro-bands with zero line-spacing (`ESC 3 0`).
   * - Mode 3 ('esc_star_33'): ESC * 33 24-dot double-density column mode with `[0x1B, 0x33, 24]` line spacing.
   */
  public buildEscPosCommandBands(
    monoBitmap: Uint8Array,
    width: number,
    height: number,
    config: ThermalPrinterConfig
  ): Uint8Array[] {
    const commandMode = config.escPosCommandMode || 'gs_v_0';
    const isXprinter58iiB = config.printerModel === 'xprinter_58iib';
    const isVozyG80 =
      (config.printerModel || 'vozy_g80') === 'vozy_g80' ||
      /vozy|g80/i.test(this.currentStatus.deviceName || '');
    const feedLinesCount = Math.max(
      1,
      Math.min(12, config.feedLines ?? (isVozyG80 ? 5 : isXprinter58iiB ? 5 : 4))
    );
    const bands: Uint8Array[] = [];

    if (commandMode === 'esc_star_33') {
      // Standard ESC/POS initialization: ESC @ (reset), ESC 7 (128-dot high-speed continuous heating), ESC a 0 (left align), ESC 3 24 (24-dot line spacing)
      bands.push(
        new Uint8Array([
          0x1b, 0x40,
          0x1b, 0x37, 15, 60, 2,
          0x1b, 0x61, 0x00,
          0x1b, 0x33, 24,
        ])
      );

      const nL = width & 0xff;
      const nH = (width >> 8) & 0xff;

      for (let startY = 0; startY < height; startY += 24) {
        // 5-byte ESC * 33 header + (width * 3) column bytes + 1-byte LF (0x0A)
        const band = new Uint8Array(5 + width * 3 + 1);
        band[0] = 0x1b;
        band[1] = 0x2a;
        band[2] = 0x21;
        band[3] = nL;
        band[4] = nH;

        let offset = 5;
        for (let x = 0; x < width; x++) {
          for (let k = 0; k < 3; k++) {
            let colByte = 0;
            for (let b = 0; b < 8; b++) {
              const py = startY + k * 8 + b;
              if (py < height && monoBitmap[py * width + x] === 1) {
                colByte |= 0x80 >> b;
              }
            }
            band[offset++] = colByte;
          }
        }
        band[offset] = 0x0a; // LF prints the 24-dot column strip
        bands.push(band);
      }

      // Restore default line spacing (ESC 2), advance past cutter/tear bar, optional VOZY G80 auditory reminder, and automatic cut
      const footer: number[] = [0x1b, 0x32, 0x1b, 0x64, Math.max(5, feedLinesCount)];
      if (config.buzzerReminder === true) {
        // ESC B 2 1: Visual and auditory reminder beep supported by VOZY G80 (only when explicitly enabled)
        footer.push(0x1b, 0x42, 0x02, 0x01);
      }
      if (config.autoCut !== false || isVozyG80 || isXprinter58iiB) {
        footer.push(0x1b, 0x69, 0x1d, 0x56, 0x42, 0x00);
      }
      bands.push(new Uint8Array(footer));
      return bands;
    }

    // High-speed continuous printhead heating configuration (ESC 7 n1 n2 n3):
    // After ESC @ (0x1B, 0x40), the printer resets maxHeatingDots to 7 (64 dots/strobe) and 800us heating time,
    // which splits dark photo rows into 5–8 strobes and triggers mid-print thermal cooldown stops.
    // Sending ESC 7 15 60 2 (128 dots per single strobe, 600us heating pulse, 20us interval) + ESC 3 0 (zero line spacing)
    // keeps the stepper motor running in one continuous non-stop motion from top to bottom!
    const rawDarkness = config?.printDarkness ?? 38;
    const density = config?.density || 'normal';
    const heatingDots = density === 'light' ? 11 : 15;
    const heatingTime = Math.max(48, Math.min(72, Math.round(58 + ((rawDarkness - 42) / 58) * 12)));
    const heatingInterval = 2;

    bands.push(
      new Uint8Array([
        0x1b, 0x40,
        0x1b, 0x37, heatingDots, heatingTime, heatingInterval,
        0x1b, 0x61, 0x00,
        0x1b, 0x33, 0x00,
      ])
    );

    const bytesWidth = width / 8; // 48 bytes for 384px (58mm), 72 bytes for 576px (80mm VOZY G80)
    const xL = bytesWidth & 0xff;
    const xH = (bytesWidth >> 8) & 0xff;

    // In default 'gs_v_0' continuous mode, emit ONE single uninterrupted GS v 0 command (capped at 900 rows = 64,800B < 65,535 uint16 limit).
    // This prevents the printer firmware from decelerating and stopping the stepper motor every 32/64 rows,
    // making the VOZY G80 and Xprinter feed continuously from top to bottom with zero horizontal stop-lines!
    const maxSafeSingleBandRows = Math.floor(64800 / bytesWidth); // 900 rows on 80mm, 1350 rows on 58mm
    const bandHeight =
      commandMode === 'gs_v_0_banded' ? 24 : Math.min(height, maxSafeSingleBandRows);

    for (let startY = 0; startY < height; startY += bandHeight) {
      const currentBandHeight = Math.min(bandHeight, height - startY);
      const pixelByteCount = bytesWidth * currentBandHeight;
      const band = new Uint8Array(8 + pixelByteCount);

      // 8-byte GS v 0 header: [0x1D, 0x76, 0x30, 0x00, xL, xH, yL, yH]
      band[0] = 0x1d;
      band[1] = 0x76;
      band[2] = 0x30;
      band[3] = 0x00;
      band[4] = xL;
      band[5] = xH;
      band[6] = currentBandHeight & 0xff;
      band[7] = (currentBandHeight >> 8) & 0xff;

      let offset = 8;
      for (let y = startY; y < startY + currentBandHeight; y++) {
        const rowOffset = y * width;
        for (let bx = 0; bx < bytesWidth; bx++) {
          let byteVal = 0;
          const basePixelX = rowOffset + bx * 8;
          for (let bit = 0; bit < 8; bit++) {
            if (monoBitmap[basePixelX + bit] === 1) {
              byteVal |= 0x80 >> bit;
            }
          }
          band[offset++] = byteVal;
        }
      }

      bands.push(band);
    }

    // Restore default line spacing (ESC 2) and advance past the cutter blade / tear bar
    const footer: number[] = [0x1b, 0x32, 0x1b, 0x64, Math.max(5, feedLinesCount)];
    if (config.buzzerReminder === true) {
      // ESC B 2 1 (0x1B 0x42 0x02 0x01): VOZY G80 Visual and Auditory Reminder chime (only when explicitly enabled)
      footer.push(0x1b, 0x42, 0x02, 0x01);
    }
    if ((config.autoCut || isVozyG80) && !isXprinter58iiB) {
      // GS V 66 0 (0x1D 0x56 0x42 0x00): Feed to cutter position and execute automatic paper cut on VOZY G80 / 80mm POS
      footer.push(0x1d, 0x56, 0x42, 0x00);
    }
    bands.push(new Uint8Array(footer));
    return bands;
  }

  private concatUint8Arrays(arrays: Uint8Array[]): Uint8Array {
    const totalLength = arrays.reduce((sum, a) => sum + a.length, 0);
    const merged = new Uint8Array(totalLength);
    let pos = 0;
    for (const a of arrays) {
      merged.set(a, pos);
      pos += a.length;
    }
    return merged;
  }

  private sliceBufferChunks(buffer: Uint8Array, maxChunkSize: number = 16384): Uint8Array[] {
    const chunks: Uint8Array[] = [];
    for (let offset = 0; offset < buffer.length; offset += maxChunkSize) {
      chunks.push(buffer.subarray(offset, Math.min(buffer.length, offset + maxChunkSize)));
    }
    return chunks;
  }

  /**
   * Splits atomic ESC/POS command bands into Bluetooth/USB write packets of at most `maxBytesPerWrite`.
   * For `GS v 0` bands (`band[0] === 0x1d && band[1] === 0x76`), slices packets on EXACT full-row boundaries
   * so every packet ends on a complete dot-row boundary and the `GS v 0` command is never interrupted.
   */
  public buildPacedPackets(
    bands: Uint8Array[],
    maxBytesPerWrite: number = 512
  ): Uint8Array[] {
    const packets: Uint8Array[] = [];
    for (const band of bands) {
      if (band.length > 8 && band[0] === 0x1d && band[1] === 0x76 && band[2] === 0x30) {
        const bytesWidth = (band[4] | (band[5] << 8)) || 48;
        // Max complete rows that fit along with the 8-byte header in the first packet
        const firstPacketRows = Math.max(1, Math.floor((maxBytesPerWrite - 8) / bytesWidth));
        const firstPacketSize = Math.min(band.length, 8 + firstPacketRows * bytesWidth);
        packets.push(band.subarray(0, firstPacketSize));

        // Max complete rows per subsequent packet
        const rowsPerPacket = Math.max(1, Math.floor(maxBytesPerWrite / bytesWidth));
        const rowAlignedStep = rowsPerPacket * bytesWidth;

        for (let offset = firstPacketSize; offset < band.length; offset += rowAlignedStep) {
          packets.push(band.subarray(offset, Math.min(band.length, offset + rowAlignedStep)));
        }
      } else {
        for (let offset = 0; offset < band.length; offset += maxBytesPerWrite) {
          packets.push(band.subarray(offset, Math.min(band.length, offset + maxBytesPerWrite)));
        }
      }
    }
    return packets;
  }

  /**
   * Builds industry-standard ESC/POS raster byte sequence by concatenating the command bands.
   */
  public buildEscPosCommands(
    monoBitmap: Uint8Array,
    width: number,
    height: number,
    config: ThermalPrinterConfig
  ): Uint8Array {
    const bands = this.buildEscPosCommandBands(monoBitmap, width, height, config);
    return this.concatUint8Arrays(bands);
  }

  /**
   * Applies the Physical Thermal Print Head Gamma & Energy Level Mapping directly to a copy of the canvas
   * for System / Silent Spooler printing, while `generateDitheredRaster` applies the exact same LUT for ESC/POS.
   */
  public applyDarknessToCanvas(
    sourceCanvas: HTMLCanvasElement,
    config: ThermalPrinterConfig
  ): HTMLCanvasElement {
    const outCanvas = document.createElement('canvas');
    outCanvas.width = sourceCanvas.width;
    outCanvas.height = sourceCanvas.height;
    const ctx = outCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return sourceCanvas;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, outCanvas.width, outCanvas.height);
    ctx.drawImage(sourceCanvas, 0, 0);

    const imgData = ctx.getImageData(0, 0, outCanvas.width, outCanvas.height);
    const d = imgData.data;

    // Sample luminance across canvas for auto-exposure analysis
    const sampleGray = new Float32Array(Math.ceil(d.length / 16));
    for (let i = 0, s = 0; i < d.length; i += 16, s++) {
      sampleGray[s] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    }

    const exposure = this.analyzeThermalImageExposure(sampleGray);
    const { energyLut } = this.computePrintHeadEnergyProfile(config, exposure, 1.0, 0);

    for (let i = 0; i < d.length; i += 4) {
      const lum = Math.round(0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2]);
      const mapped = energyLut[Math.max(0, Math.min(255, lum))];
      d[i] = mapped;
      d[i + 1] = mapped;
      d[i + 2] = mapped;
    }

    ctx.putImageData(imgData, 0, 0);
    return outCanvas;
  }

  public classifyPrinterError(rawMessage?: string, paperRemainingPercent: number = 100): {
    category: PrinterErrorCategory;
    title: string;
    message: string;
    checklist: string[];
  } {
    const lower = (rawMessage || '').toLowerCase();

    if (
      paperRemainingPercent <= 0 ||
      lower.includes('out of paper') ||
      lower.includes('paper out') ||
      lower.includes('no paper') ||
      lower.includes('paper roll empty')
    ) {
      return {
        category: 'paper_out',
        title: 'Out of Thermal Paper',
        message:
          rawMessage ||
          'The thermal paper roll appears to be empty. Load a fresh 58mm/80mm thermal paper roll and tap Reprint.',
        checklist: [
          'Open the printer paper cover latch and remove the empty core.',
          'Drop in a fresh thermal paper roll with the glossy thermal side facing the print head.',
          'Pull a small leader tip past the cutter edge and close the cover firmly until it clicks.',
          'Tap "Mark Paper Reloaded" and then tap "Reprint Photo Now".',
        ],
      };
    }

    if (
      lower.includes('jam') ||
      lower.includes('stall') ||
      lower.includes('cover open') ||
      lower.includes('buffer full') ||
      lower.includes('timed out') ||
      lower.includes('timeout') ||
      lower.includes('cutter') ||
      lower.includes('overheat')
    ) {
      return {
        category: 'paper_jam',
        title: 'Paper Jam or Feed Stall Detected',
        message:
          rawMessage ||
          'The printer mechanism stalled while feeding paper. Check for a creased paper jam or unlatched cover.',
        checklist: [
          'Press the printer cover release lever to open the thermal paper compartment.',
          'Gently clear any jammed, creased, or torn thermal paper from the roller and auto-cutter blade.',
          'Ensure the paper roll feeds straight and close the cover latch until both sides click shut.',
          'Tap "Check Connection" to verify readiness, then tap "Reprint Photo Now".',
        ],
      };
    }

    return {
      category: 'disconnected',
      title: 'Printer Disconnected',
      message:
        rawMessage ||
        'Communication with the thermal printer was interrupted. Check the power switch and USB or Bluetooth connection.',
      checklist: [
        'Verify the thermal printer is powered ON (green/blue power LED lit, no flashing red error LED).',
        'For USB Cord: check that the USB / OTG cable is firmly seated in both the tablet and printer.',
        'For Bluetooth: ensure Bluetooth is ON and the printer (e.g. VOZY G80 / Xprinter) is paired.',
        'Tap "Check Connection" below to auto-reconnect, then tap "Reprint Photo Now".',
      ],
    };
  }

  private withTransferTimeout<T>(
    promise: Promise<T>,
    timeoutMs: number,
    timeoutReason: string
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(timeoutReason));
      }, timeoutMs);
      promise
        .then((val) => {
          clearTimeout(timer);
          resolve(val);
        })
        .catch((err) => {
          clearTimeout(timer);
          reject(err);
        });
    });
  }

  private recordFailureStatus(errorMsg: string, paperRemainingPercent: number = 100): PrinterErrorCategory {
    const classified = this.classifyPrinterError(errorMsg, paperRemainingPercent);
    this.currentStatus = {
      ...this.currentStatus,
      isConnected: classified.category === 'paper_jam' || classified.category === 'paper_out',
      error: classified.message,
      errorCategory: classified.category,
    };
    this.notify();
    return classified.category;
  }

  public clearPrinterError(): void {
    if (this.currentStatus.error || this.currentStatus.errorCategory) {
      this.currentStatus = {
        ...this.currentStatus,
        isConnected: true,
        error: undefined,
        errorCategory: 'none',
      };
      this.notify();
    }
  }

  /**
   * Actively tests the live printer link (USB, Bluetooth, Serial, Network, or System Bridge)
   * and returns a structured diagnostic report for the PrintAndShareScreen diagnostic modal.
   */
  public async runDiagnosticCheck(
    paperRemainingPercent: number = 100
  ): Promise<PrinterDiagnosticReport> {
    const mode = this.currentStatus.connectionType;
    const deviceName = this.currentStatus.deviceName || 'Thermal Printer';

    // 1. Check paper roll telemetry exhaustion first
    if (paperRemainingPercent <= 0) {
      const info = this.classifyPrinterError(
        'Thermal paper roll level is at 0%. Reload paper roll and reset paper counter.',
        0
      );
      return {
        healthy: false,
        category: 'paper_out',
        title: info.title,
        message: info.message,
        connectionType: mode,
        deviceName,
        paperRemainingPercent,
        checklist: info.checklist,
        timestamp: Date.now(),
      };
    }

    // 2. Probe and attempt automatic wake/reconnection per transport type
    let reconnected = false;
    if (mode === 'bluetooth') {
      reconnected = await this.reconnectRememberedBluetooth();
      if (!reconnected && !this.nativeBluetoothActive && !this.bluetoothCharacteristic) {
        const info = this.classifyPrinterError(
          this.currentStatus.error ||
            `Could not reach ${deviceName} over Bluetooth. Check printer power or tap Re-Pair Bluetooth.`,
          paperRemainingPercent
        );
        this.currentStatus = {
          ...this.currentStatus,
          isConnected: false,
          error: info.message,
          errorCategory: 'disconnected',
        };
        this.notify();
        return {
          healthy: false,
          category: 'disconnected',
          title: info.title,
          message: info.message,
          connectionType: mode,
          deviceName,
          paperRemainingPercent,
          checklist: info.checklist,
          timestamp: Date.now(),
        };
      }
    } else if (mode === 'usb') {
      reconnected = await this.reconnectRememberedUsb();
      if (!reconnected && !this.nativeUsbActive && (!this.usbDevice || this.usbEndpointNumber === null)) {
        const info = this.classifyPrinterError(
          this.currentStatus.error ||
            `No active USB connection to ${deviceName}. Check the USB / OTG cable or tap Re-Pair USB.`,
          paperRemainingPercent
        );
        this.currentStatus = {
          ...this.currentStatus,
          isConnected: false,
          error: info.message,
          errorCategory: 'disconnected',
        };
        this.notify();
        return {
          healthy: false,
          category: 'disconnected',
          title: info.title,
          message: info.message,
          connectionType: mode,
          deviceName,
          paperRemainingPercent,
          checklist: info.checklist,
          timestamp: Date.now(),
        };
      }
    } else if (mode === 'serial') {
      reconnected = await this.reconnectRememberedSerial();
      if (!reconnected && (!this.serialPort || !this.serialPort.writable)) {
        const info = this.classifyPrinterError(
          this.currentStatus.error || 'USB-Serial port is not open or cable was unplugged.',
          paperRemainingPercent
        );
        return {
          healthy: false,
          category: 'disconnected',
          title: info.title,
          message: info.message,
          connectionType: mode,
          deviceName,
          paperRemainingPercent,
          checklist: info.checklist,
          timestamp: Date.now(),
        };
      }
    } else if (mode === 'network') {
      const ip = this.networkIp;
      const port = this.networkPort || 9100;
      try {
        const controller = new AbortController();
        const t = setTimeout(() => controller.abort(), 2200);
        await fetch(`http://${ip}:${port}/`, {
          method: 'GET',
          mode: 'no-cors',
          signal: controller.signal,
        });
        clearTimeout(t);
        reconnected = true;
      } catch {
        const info = this.classifyPrinterError(
          `Network printer at ${ip}:${port} did not respond. Verify Wi-Fi connection and printer IP.`,
          paperRemainingPercent
        );
        return {
          healthy: false,
          category: 'disconnected',
          title: info.title,
          message: info.message,
          connectionType: mode,
          deviceName,
          paperRemainingPercent,
          checklist: info.checklist,
          timestamp: Date.now(),
        };
      }
    } else if (mode === 'system') {
      const bridgeOk = await this.probeSilentBridge();
      const usbOk = !bridgeOk ? await this.reconnectRememberedUsb() : false;
      const btOk = !bridgeOk && !usbOk ? await this.reconnectRememberedBluetooth() : false;
      reconnected = bridgeOk || usbOk || btOk;
      if (!reconnected) {
        const info = this.classifyPrinterError(
          'No thermal printer connected. Connect your printer via Bluetooth, USB cord, or 1-Click Auto-Print Bridge.',
          paperRemainingPercent
        );
        this.currentStatus = {
          ...this.currentStatus,
          isConnected: false,
          error: info.message,
          errorCategory: 'disconnected',
        };
        this.notify();
        return {
          healthy: false,
          category: 'disconnected',
          title: info.title,
          message: info.message,
          connectionType: mode,
          deviceName,
          paperRemainingPercent,
          checklist: info.checklist,
          timestamp: Date.now(),
        };
      }
    } else {
      // Virtual mode: only treat as healthy if explicitly enabled by admin, otherwise check real hardware
      if (this.explicitVirtualMode) {
        reconnected = true;
      } else {
        const usbOk = await this.reconnectRememberedUsb();
        const btOk = !usbOk ? await this.reconnectRememberedBluetooth() : false;
        const bridgeOk = !usbOk && !btOk ? await this.probeSilentBridge() : false;
        reconnected = usbOk || btOk || bridgeOk;
        if (!reconnected) {
          const info = this.classifyPrinterError(
            'No thermal printer connected. Connect your printer via Bluetooth or USB cord below, then tap Reprint Photo Now.',
            paperRemainingPercent
          );
          this.currentStatus = {
            ...this.currentStatus,
            isConnected: false,
            deviceName: 'No Printer Connected',
            error: info.message,
            errorCategory: 'disconnected',
          };
          this.notify();
          return {
            healthy: false,
            category: 'disconnected',
            title: info.title,
            message: info.message,
            connectionType: mode,
            deviceName: 'No Printer Connected',
            paperRemainingPercent,
            checklist: info.checklist,
            timestamp: Date.now(),
          };
        }
      }
    }

    // Connection verified healthy — clear any lingering error
    this.clearPrinterError();
    return {
      healthy: true,
      category: 'none',
      title: 'Printer Connected & Ready',
      message: `${this.currentStatus.deviceName} is online and ready to print.`,
      connectionType: this.currentStatus.connectionType,
      deviceName: this.currentStatus.deviceName,
      paperRemainingPercent,
      checklist: [
        'Connection link verified active.',
        'Thermal paper roll status ready.',
        'Tap "Reprint Photo Now" to print your photo receipt.',
      ],
      timestamp: Date.now(),
    };
  }

  /**
   * Executes the print job across USB Cord, USB-Serial, Wireless Bluetooth, Wireless Network IP, Universal System Driver, or Virtual Simulator.
   * Streams the entire photostrip in a single continuous non-stop motion with zero mid-print pauses.
   */
  public async print(
    canvas: HTMLCanvasElement,
    config: ThermalPrinterConfig,
    onProgress?: (percent: number, statusText: string) => void
  ): Promise<{
    success: boolean;
    previewDataUrl: string;
    error?: string;
    errorCategory?: PrinterErrorCategory;
  }> {
    soundEffects.playPrintingMotor();
    this.isPrintingBusy = true;

    try {
      const copies = Math.max(1, Math.min(50, Math.round(Number(config.printCopies) || 1)));
      let mode = this.currentStatus.connectionType;

      // If running inside the Android .APK, pre-verify/wake the native USB OTG or Bluetooth SPP socket BEFORE
      // rasterizing so this.currentStatus.deviceName (58mm vs 80mm) is accurate and the socket is already warm!
      if (typeof window !== 'undefined' && window.AndroidPrinter) {
        if (window.AndroidPrinter.hasUsbPrinter?.()) {
          mode = 'usb';
          if (!this.nativeUsbActive && window.AndroidPrinter.connectUsb) {
            const connRes = window.AndroidPrinter.connectUsb();
            if (connRes && connRes.startsWith('OK:')) {
              this.nativeUsbActive = true;
              const usbName = connRes.slice(3) || 'VOZY G80 (USB OTG)';
              this.currentStatus = {
                isConnected: true,
                connectionType: 'usb',
                deviceName: usbName,
                details: 'Connected via Native Android USB OTG Host',
              };
              safeStorageSet('snapkiosk_printer_type', 'usb');
              safeStorageSet('snapkiosk_printer_name', usbName);
              this.notify();
            }
          }
        } else if (mode === 'virtual' || mode === 'bluetooth') {
          mode = 'bluetooth';
          if (!this.nativeBluetoothActive && window.AndroidPrinter.connectBluetooth) {
            const connRes = window.AndroidPrinter.connectBluetooth();
            if (connRes && connRes.startsWith('OK:')) {
              this.nativeBluetoothActive = true;
              const btName = connRes.slice(3) || 'VOZY G80 (Bluetooth)';
              this.currentStatus = {
                isConnected: true,
                connectionType: 'bluetooth',
                deviceName: btName,
                details: 'Connected via Native Android Bluetooth SPP',
              };
              safeStorageSet('snapkiosk_printer_type', 'bluetooth');
              safeStorageSet('snapkiosk_printer_name', btName);
              this.notify();
            }
          }
        }
      }

      // VOZY G80 and 80mm POS printers use 576 dots/line (72 bytes/row); Xprinter 58iiB / KPrinter_461a / 58mm printers use 384 dots/line (48 bytes/row)
      const deviceNameStr = this.currentStatus.deviceName || '';
      const isExplicit58mmDevice =
        /xprinter|xp-?58|58iib|58iih|kprinter|mp58|58mm|pos-?58|mtp-?2|pt-?210/i.test(
          deviceNameStr
        );
      const isExplicit80mmDevice =
        /vozy|g80|pos-?80|xp-?80|80mm|tm-?t88|tm-?t20/i.test(deviceNameStr);
      const is58mmHardware =
        isExplicit58mmDevice ||
        (!isExplicit80mmDevice &&
          (config.printerModel === 'xprinter_58iib' ||
            config.printerModel === 'kprinter_461a' ||
            config.printerModel === 'generic_58mm' ||
            config.paperWidthMm === 58));
      const is80mmModel =
        !is58mmHardware &&
        (isExplicit80mmDevice ||
          (config.printerModel || 'vozy_g80') === 'vozy_g80' ||
          config.printerModel === 'epson_80mm' ||
          config.paperWidthMm === 80);
      const targetWidth = is58mmHardware ? 384 : is80mmModel ? 576 : 384;

      onProgress?.(15, 'Calibrating print head gamma & energy curve...');
      // Automatically add custom header image and/or text to the top of every printed receipt if not already applied
      const receiptCanvas = await prependCustomHeaderToCanvas(canvas, config);

      const calibratedCanvas = this.applyDarknessToCanvas(receiptCanvas, config);
      const hdPreviewUrl = calibratedCanvas.toDataURL('image/jpeg', 0.96);

      const dithered = this.generateDitheredRaster(
        receiptCanvas,
        targetWidth,
        1.0,
        0,
        config
      );

      onProgress?.(35, 'Compiling continuous ESC/POS raster stream...');
      const commandBands = this.buildEscPosCommandBands(
        dithered.bitmap,
        dithered.width,
        dithered.height,
        config
      );
      const escposBytes = this.concatUint8Arrays(commandBands);
      // Row-aligned 15,552-byte packets (216 * 72B = 324 * 48B = 15,552B < 16KB USB bulk ceiling) so a dot-row is NEVER split across USB packets
      const usbBulkChunks = this.buildPacedPackets(commandBands, 15552);

      // 1. Universal System / OS Printer Mode (USB Cord or Wireless via Silent Bridge / WebUSB — zero popup)
      if (mode === 'system') {
        const sysRes = await this.printViaSystemDriver(
          calibratedCanvas,
          config.paperWidthMm || (is80mmModel ? 80 : 58),
          copies,
          onProgress,
          escposBytes,
          commandBands
        );
        if (sysRes.success) {
          this.clearPrinterError();
          soundEffects.playPaperCut();
          return {
            success: true,
            previewDataUrl: hdPreviewUrl,
          };
        }
        const errCat = this.recordFailureStatus(sysRes.error || 'System print spooler error.');
        return {
          success: false,
          previewDataUrl: hdPreviewUrl,
          error: sysRes.error,
          errorCategory: errCat,
        };
      }

      // 2. USB Cord Flow (Native Android USB Host OR WebUSB) — Continuous Row-Aligned Bulk Transfers with 0ms Delay
      if (mode === 'usb') {
        // A. Native Android USB OTG Host
        if (typeof window !== 'undefined' && window.AndroidPrinter?.printUsbBase64) {
          try {
            if (!this.nativeUsbActive && window.AndroidPrinter.connectUsb) {
              const connRes = window.AndroidPrinter.connectUsb();
              if (connRes && connRes.startsWith('OK:')) {
                this.nativeUsbActive = true;
                const usbName = connRes.slice(3) || 'VOZY G80 (USB OTG)';
                this.currentStatus = {
                  isConnected: true,
                  connectionType: 'usb',
                  deviceName: usbName,
                  details: 'Connected via Native Android USB OTG Host',
                };
                safeStorageSet('snapkiosk_printer_type', 'usb');
                safeStorageSet('snapkiosk_printer_name', usbName);
                this.notify();
              } else if (connRes && connRes.startsWith('ERR:')) {
                throw new Error(connRes.replace(/^ERR:/, ''));
              }
            }
            const usbB64Chunks = usbBulkChunks.map((chunk) => uint8ToBase64(chunk));
            for (let c = 0; c < copies; c++) {
              const copyLabel = copies > 1 ? ` (Copy ${c + 1}/${copies})` : '';
              onProgress?.(60, `Streaming continuously to USB OTG printer${copyLabel}...`);
              for (let p = 0; p < usbB64Chunks.length; p++) {
                const res = window.AndroidPrinter.printUsbBase64(usbB64Chunks[p]);
                if (!res || !res.startsWith('OK')) {
                  throw new Error((res || 'Android USB transfer failed').replace(/^ERR:/, ''));
                }
              }
              soundEffects.playPaperCut();
              if (c < copies - 1) {
                await new Promise((r) => setTimeout(r, 700));
              }
            }
            this.clearPrinterError();
            onProgress?.(100, 'USB Print complete!');
            return { success: true, previewDataUrl: hdPreviewUrl };
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            // If WebUSB is not available (Android APK WebView), return the specific USB OTG message
            if (typeof navigator === 'undefined' || !('usb' in navigator) || !navigator.usb) {
              const errCat = this.recordFailureStatus(`USB OTG: ${msg}`);
              return {
                success: false,
                previewDataUrl: hdPreviewUrl,
                error: `USB OTG: ${msg}`,
                errorCategory: errCat,
              };
            }
          }
        }

        // B. WebUSB Direct Continuous Bulk Transfer (with automatic wake-reconnect if tablet was locked)
        if (!this.usbDevice || this.usbEndpointNumber === null || !(this.usbDevice as any).opened) {
          onProgress?.(45, 'Waking remembered USB printer...');
          await this.reconnectRememberedUsb();
        }

        if (this.usbDevice && this.usbEndpointNumber !== null) {
          try {
            for (let c = 0; c < copies; c++) {
              const copyLabel = copies > 1 ? ` (Copy ${c + 1}/${copies})` : '';
              onProgress?.(60, `Streaming continuously to USB printer${copyLabel}...`);
              for (let p = 0; p < usbBulkChunks.length; p++) {
                try {
                  await this.withTransferTimeout(
                    this.usbDevice.transferOut(
                      this.usbEndpointNumber,
                      usbBulkChunks[p] as unknown as BufferSource
                    ),
                    4500,
                    'Printer hardware buffer stalled mid-feed (possible paper jam, cover open, or out of paper).'
                  );
                } catch {
                  // Re-claim USB interface once if tablet lock suspended the endpoint
                  await this.openAndClaimUsbDevice(this.usbDevice);
                  await this.withTransferTimeout(
                    this.usbDevice.transferOut(
                      this.usbEndpointNumber!,
                      usbBulkChunks[p] as unknown as BufferSource
                    ),
                    4500,
                    'Printer hardware buffer stalled mid-feed (possible paper jam, cover open, or out of paper).'
                  );
                }
              }
              soundEffects.playPaperCut();
              if (c < copies - 1) {
                await new Promise((r) => setTimeout(r, 700));
              }
            }
            this.clearPrinterError();
            onProgress?.(100, 'Print complete!');
            return { success: true, previewDataUrl: hdPreviewUrl };
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            const errCat = this.recordFailureStatus(`USB print failed: ${msg}`);
            return {
              success: false,
              previewDataUrl: hdPreviewUrl,
              error: `USB print failed: ${msg}`,
              errorCategory: errCat,
            };
          }
        }

        const usbMissingMsg =
          'No USB printer connected. Check the USB / OTG cable or tap "Check Connection" to reconnect.';
        const errCat = this.recordFailureStatus(usbMissingMsg);
        return {
          success: false,
          previewDataUrl: hdPreviewUrl,
          error: usbMissingMsg,
          errorCategory: errCat,
        };
      }

      // 3. USB-Serial Cord Flow (Web Serial API) — Continuous Stream with 0ms Delay
      if (mode === 'serial') {
        if (!this.serialPort || !this.serialPort.writable) {
          await this.reconnectRememberedSerial();
        }
        if (this.serialPort && this.serialPort.writable) {
          try {
            const writer = this.serialPort.writable.getWriter();
            for (let c = 0; c < copies; c++) {
              const copyLabel = copies > 1 ? ` (Copy ${c + 1}/${copies})` : '';
              onProgress?.(60, `Writing continuously to Serial USB${copyLabel}...`);
              for (let p = 0; p < usbBulkChunks.length; p++) {
                await this.withTransferTimeout(
                  writer.write(usbBulkChunks[p]),
                  4500,
                  'Serial printer buffer stalled mid-feed (possible paper jam or cover open).'
                );
              }
              soundEffects.playPaperCut();
              if (c < copies - 1) {
                await new Promise((r) => setTimeout(r, 700));
              }
            }
            writer.releaseLock();
            this.clearPrinterError();
            onProgress?.(100, 'Print complete!');
            return { success: true, previewDataUrl: hdPreviewUrl };
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            const errCat = this.recordFailureStatus(`USB-Serial print failed: ${msg}`);
            return {
              success: false,
              previewDataUrl: hdPreviewUrl,
              error: `USB-Serial print failed: ${msg}`,
              errorCategory: errCat,
            };
          }
        }
        const serialMissingMsg = 'USB-Serial printer port is disconnected. Check the USB cable and tap Check Connection.';
        const errCat = this.recordFailureStatus(serialMissingMsg);
        return {
          success: false,
          previewDataUrl: hdPreviewUrl,
          error: serialMissingMsg,
          errorCategory: errCat,
        };
      }

      // 4. Wireless Bluetooth Flow (Native Android Classic SPP OR Web Bluetooth BLE) — Single Uninterrupted Continuous Stream
      if (mode === 'bluetooth') {
        if (
          typeof window !== 'undefined' &&
          window.AndroidPrinter?.printBluetoothBase64
        ) {
          try {
            if (!this.nativeBluetoothActive && window.AndroidPrinter.connectBluetooth) {
              const connRes = window.AndroidPrinter.connectBluetooth();
              if (connRes && connRes.startsWith('OK:')) {
                this.nativeBluetoothActive = true;
                const btName = connRes.slice(3) || 'VOZY G80 (Bluetooth)';
                this.currentStatus = {
                  isConnected: true,
                  connectionType: 'bluetooth',
                  deviceName: btName,
                  details: 'Connected via Native Android Bluetooth SPP',
                };
                safeStorageSet('snapkiosk_printer_type', 'bluetooth');
                safeStorageSet('snapkiosk_printer_name', btName);
                this.notify();
              } else if (connRes && (connRes.startsWith('ERR:') || connRes.startsWith('FALLBACK:'))) {
                throw new Error(connRes.replace(/^(ERR:|FALLBACK:)/, ''));
              }
            }
            // Pre-encode the entire receipt stream ONCE and send in a single native BluetoothSocket write call per copy
            // so the printer stepper motor never pauses between 8KB JS-to-Java IPC chunks!
            const fullReceiptB64 = uint8ToBase64(escposBytes);
            for (let c = 0; c < copies; c++) {
              const copyLabel = copies > 1 ? ` (Copy ${c + 1}/${copies})` : '';
              onProgress?.(60, `Transmitting continuously via Bluetooth SPP${copyLabel}...`);
              const res = window.AndroidPrinter.printBluetoothBase64(fullReceiptB64);
              if (!res || !res.startsWith('OK')) {
                throw new Error((res || 'Bluetooth SPP print failed').replace(/^(ERR:|FALLBACK:)/, ''));
              }
              soundEffects.playPaperCut();
              if (c < copies - 1) {
                await new Promise((r) => setTimeout(r, 800));
              }
            }
            this.clearPrinterError();
            onProgress?.(100, 'Bluetooth Print complete!');
            return { success: true, previewDataUrl: hdPreviewUrl };
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            if (typeof navigator === 'undefined' || !('bluetooth' in navigator) || !navigator.bluetooth) {
              const errCat = this.recordFailureStatus(`Bluetooth: ${msg}`);
              return {
                success: false,
                previewDataUrl: hdPreviewUrl,
                error: `Bluetooth: ${msg}`,
                errorCategory: errCat,
              };
            }
          }
        }

        // If Bluetooth GATT slept while the tablet was locked, automatically wake and reconnect it before printing!
        if (!this.bluetoothDevice?.gatt?.connected || !this.bluetoothCharacteristic) {
          onProgress?.(42, 'Waking remembered Bluetooth printer...');
          await this.reconnectRememberedBluetooth();
        }

        if (this.bluetoothCharacteristic) {
          try {
            this.bleMaxChunkBytes = 504;

            for (let c = 0; c < copies; c++) {
              const copyLabel = copies > 1 ? ` (Copy ${c + 1}/${copies})` : '';
              onProgress?.(60, `Transmitting continuously via Bluetooth${copyLabel}...`);
              try {
                await this.withTransferTimeout(
                  this.writeBleChunkSafe(this.bluetoothCharacteristic!, escposBytes),
                  18000,
                  'Bluetooth printer stream stalled mid-feed (possible paper jam, cover open, or printer powered off).'
                );
              } catch {
                // Reconnect once if GATT dropped during wake transition and retry
                await this.reconnectRememberedBluetooth();
                if (!this.bluetoothCharacteristic) {
                  throw new Error('Printer disconnected or still waking up — check power/paper and tap Reprint');
                }
                await this.withTransferTimeout(
                  this.writeBleChunkSafe(this.bluetoothCharacteristic, escposBytes),
                  18000,
                  'Bluetooth printer stream stalled mid-feed (possible paper jam, cover open, or printer powered off).'
                );
              }
              soundEffects.playPaperCut();
              if (c < copies - 1) {
                await new Promise((r) => setTimeout(r, 800));
              }
            }
            this.clearPrinterError();
            onProgress?.(100, 'Print complete!');
            return { success: true, previewDataUrl: hdPreviewUrl };
          } catch (err: unknown) {
            const msg = err instanceof Error ? err.message : String(err);
            const errCat = this.recordFailureStatus(`Bluetooth print failed: ${msg}`);
            return {
              success: false,
              previewDataUrl: hdPreviewUrl,
              error: `Bluetooth print failed: ${msg}`,
              errorCategory: errCat,
            };
          }
        }

        const btMissingMsg =
          'No Bluetooth printer connected. Power ON the printer and tap "Check Connection" to connect.';
        const errCat = this.recordFailureStatus(btMissingMsg);
        return {
          success: false,
          previewDataUrl: hdPreviewUrl,
          error: btMissingMsg,
          errorCategory: errCat,
        };
      }

    // 5. Wireless Wi-Fi / LAN Network Printer Flow (Port 9100 Raw TCP / WebSocket / HTTP)
    if (mode === 'network') {
      const ip = config.networkIp || this.networkIp;
      const port = config.networkPort || this.networkPort || 9100;

      // A. Native Android TCP Socket (works offline on local Wi-Fi with any raw port 9100 printer)
      if (typeof window !== 'undefined' && window.AndroidPrinter?.printTcpBase64) {
        try {
          const b64 = uint8ToBase64(escposBytes);
          for (let c = 0; c < copies; c++) {
            onProgress?.(
              50 + Math.round((c / copies) * 45),
              copies > 1
                ? `Printing Wireless copy ${c + 1} of ${copies} (${ip}:${port})...`
                : `Sending to Wireless Printer ${ip}:${port}...`
            );
            const res = window.AndroidPrinter.printTcpBase64(ip, port, b64);
            if (!res || !res.startsWith('OK')) {
              throw new Error(res || 'TCP socket print failed');
            }
            soundEffects.playPaperCut();
            if (c < copies - 1) {
              await new Promise((r) => setTimeout(r, 850));
            }
          }
          this.clearPrinterError();
          onProgress?.(100, 'Wireless Network Print complete!');
          return { success: true, previewDataUrl: hdPreviewUrl };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          const errCat = this.recordFailureStatus(`Network print (${ip}:${port}) failed: ${msg}`);
          return {
            success: false,
            previewDataUrl: hdPreviewUrl,
            error: `Network print (${ip}:${port}) failed: ${msg}`,
            errorCategory: errCat,
          };
        }
      }

      // B. Browser HTTP / WebSocket Local Relay to IP Printer
      try {
        for (let c = 0; c < copies; c++) {
          onProgress?.(
            50 + Math.round((c / copies) * 45),
            copies > 1
              ? `Transmitting copy ${c + 1} of ${copies} to ${ip}:${port}...`
              : `Transmitting to Wireless Printer ${ip}:${port}...`
          );
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), 5000);
          await fetch(`http://${ip}:${port}/`, {
            method: 'POST',
            mode: 'no-cors',
            body: new Blob([escposBytes.buffer as ArrayBuffer], { type: 'application/octet-stream' }),
            signal: controller.signal,
          });
          clearTimeout(timeoutId);
          soundEffects.playPaperCut();
          if (c < copies - 1) {
            await new Promise((r) => setTimeout(r, 850));
          }
        }
        this.clearPrinterError();
        onProgress?.(100, 'Wireless Print sent!');
        return { success: true, previewDataUrl: hdPreviewUrl };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const netErrMsg = `Could not reach wireless printer at ${ip}:${port} (${msg}). Ensure printer is on the same Wi-Fi network.`;
        const errCat = this.recordFailureStatus(netErrMsg);
        return {
          success: false,
          previewDataUrl: hdPreviewUrl,
          error: netErrMsg,
          errorCategory: errCat,
        };
      }
    }

      // 6. Virtual Simulator Flow (only when explicitly enabled; otherwise attempt real hardware wake or report disconnected)
      if (!this.explicitVirtualMode) {
        const wokeUsb = await this.reconnectRememberedUsb();
        const wokeBt = !wokeUsb ? await this.reconnectRememberedBluetooth() : false;
        const wokeBridge = !wokeUsb && !wokeBt ? await this.probeSilentBridge() : false;
        if (wokeUsb || wokeBt || wokeBridge) {
          return await this.print(canvas, config, onProgress);
        }
        const noPrinterMsg =
          'No thermal printer connected. Connect your printer via Bluetooth or USB cord in Printer Settings below, then tap Reprint Photo Now.';
        const errCat = this.recordFailureStatus(noPrinterMsg);
        return {
          success: false,
          previewDataUrl: hdPreviewUrl,
          error: noPrinterMsg,
          errorCategory: errCat,
        };
      }

      onProgress?.(60, copies > 1 ? `Simulating ${copies} thermal print copies...` : 'Simulating thermal print head feed...');
      await new Promise((r) => setTimeout(r, 700));
      onProgress?.(85, 'Cutting thermal paper strip...');
      soundEffects.playPaperCut();
      await new Promise((r) => setTimeout(r, 400));
      onProgress?.(100, 'Thermal strip ready!');

      return {
        success: true,
        previewDataUrl: hdPreviewUrl,
      };
    } finally {
      this.isPrintingBusy = false;
    }
  }
}

export const thermalPrinterService = new ThermalPrinterService();
