import {EventEmitter} from 'events';
import {exec, execFile} from 'child_process';
import {readFileSync} from 'fs';

// Helper to run the system df command and parse srv space
function getSrvSpace() {
    return new Promise((resolve) => {
        exec('df -B1 /srv', (err, stdout) => {
            // Fallback default values (100 GB) if the command fails
            const fallback = {
                totalBytes: 100000000000, // 100 GB
                usedBytes: 15300000000,   // ~15.3 GB
                availBytes: 84700000000   // ~84.7 GB
            };

            if (err || ! stdout) {
                resolve(fallback);
                return;
            }

            const lines = stdout.trim().split('\n');
            if (lines.length < 2) {
                resolve(fallback);
                return;
            }

            const parts = lines[1].split(/\s+/);
            const totalBytes = parseInt(parts[1], 10);
            const usedBytes = parseInt(parts[2], 10);
            const availBytes = parseInt(parts[3], 10);

            resolve({
                totalBytes: isNaN(totalBytes) ? fallback.totalBytes : totalBytes,
                usedBytes: isNaN(usedBytes) ? fallback.usedBytes : usedBytes,
                availBytes: isNaN(availBytes) ? fallback.availBytes : availBytes
            });
        });
    });
}

// Invented two-disk layout, used when the real drive's SMART data can't be read.
function fakeDiskSlots(space) {
    return {
        slotList: [
            {
                index: 1,
                state: 3, // SlotState.SLOT_STATE_PRESENT -> "PRESENT"
                disk: {
                    device: '/dev/sda',
                    status: 1, // DeviceHealthStatus.DEVICE_HEALTH_STATUS_HEALTHY -> "healthy"
                    info: {
                        smartInfo: {
                            type: 1,         // DiskType.DISK_TYPE_HDD -> "HDD"
                            protocol: 1,     // DiskProtocol.DISK_PROTOCOL_SATA -> "sata"
                            sectorFormat: 2, // DiskSectorFormat.DISK_SECTOR_FORMAT_512N -> "512n"
                            firmware: 'WD10FFBX',
                            model: 'WDC WD10EFAX-68KN9N0',
                            serial: 'WD-W1C2E3G4',
                            sizeBytes: space.totalBytes, // Matched dynamically with host srv size
                            hdd: {rpm: 5400},
                            sata: {version: 'SATA 3.0'}
                        },
                        smartAttr: {
                            hdd: {badSectorCount: 0},
                            powerOnHours: 12000,
                            temperatureCelsius: 32
                        },
                        raidState: 2,       // DiskRaidState.DISK_RAID_STATE_ACTIVE
                        assignmentState: 3, // DiskAssignmentState.DISK_ASSIGNMENT_STATE_ASSIGNED -> "assigned" (initialized)
                        abnormalInfo: {
                            riskReasonsList: [],
                            incompatibleReasonsList: []
                        }
                    },
                    stats: {},
                    identifier: 'wd-w1c2e3g4-identifier'
                }
            },
            {
                index: 2,
                state: 3, // SlotState.SLOT_STATE_PRESENT -> "PRESENT"
                disk: {
                    device: '/dev/sdb',
                    status: 1, // DeviceHealthStatus.DEVICE_HEALTH_STATUS_HEALTHY -> "healthy"
                    info: {
                        smartInfo: {
                            type: 1,         // DiskType.DISK_TYPE_HDD -> "HDD"
                            protocol: 1,     // DiskProtocol.DISK_PROTOCOL_SATA -> "sata"
                            sectorFormat: 2, // DiskSectorFormat.DISK_SECTOR_FORMAT_512N -> "512n"
                            firmware: 'WD10FFBX',
                            model: 'WDC WD10EFAX-68KN9N0',
                            serial: 'WD-W5F6G7H8',
                            sizeBytes: space.totalBytes, // Matched dynamically with host srv size
                            hdd: {rpm: 5400},
                            sata: {version: 'SATA 3.0'}
                        },
                        smartAttr: {
                            hdd: {badSectorCount: 0},
                            powerOnHours: 11950,
                            temperatureCelsius: 33
                        },
                        raidState: 2,       // DiskRaidState.DISK_RAID_STATE_ACTIVE
                        assignmentState: 3, // DiskAssignmentState.DISK_ASSIGNMENT_STATE_ASSIGNED -> "assigned" (initialized)
                        abnormalInfo: {
                            riskReasonsList: [],
                            incompatibleReasonsList: []
                        }
                    },
                    stats: {},
                    identifier: 'wd-w5f6g7h8-identifier'
                }
            }
        ]
    };
}

// --- Real disk identity and SMART for diskState ---------------------------
// Report the physical drive behind STORAGE_DISK in slot 1 with its real model,
// serial and SMART health. If SMART can't be read (no device access, NFS,
// macOS volumes, ...), fall back to the invented disks above. unifi-core runs
// unprivileged, but its sudoers rule already allows /usr/sbin/smartctl; that
// mock hands `-j` (JSON) calls to the real binary, /usr/sbin/smartctl.real.
const SMART_CACHE_MS = 5 * 60 * 1000; // SMART changes slowly, don't query every 30 s
// What to put in the second UNVR slot: 'empty' (no disk) or 'placeholder'.
const SECOND_SLOT = 'empty';

// DeviceHealthStatus / DiskRiskReason values from unifi/firmware/storage/v2
const HEALTH = {HEALTHY: 1, AT_RISK: 2, BROKEN: 3};
const RISK = {
    SMART_CHECK_FAILED: 1,
    TOO_MANY_BAD_SECTORS: 3,
    TOO_MANY_UNCORRECTABLE_SECTORS: 5,
};

// Whole disk behind STORAGE_DISK (see storage_disk.sh): /dev/sda1 -> /dev/sda.
function storageDiskDevice() {
    let disk = '/dev/sda';
    try {
        const match = readFileSync('/etc/default/storage_disk', 'utf8').match(/^STORAGE_DISK=(\S+)/m);
        if (match) {
            disk = match[1];
        }
    } catch {
        // keep default
    }
    return disk.replace(/(nvme\d+n\d+|mmcblk\d+)p\d+$/, '$1').replace(/^(\/dev\/[a-z]+)\d+$/, '$1');
}

function readSmart(device, type) {
    const args = ['-n', '/usr/sbin/smartctl', '-j', '-n', 'standby', '-i', '-H', '-A', '-l', 'error'];
    if (type) {
        args.push('-d', type);
    }
    args.push(device);
    return new Promise((resolve) => {
        execFile('sudo', args, {timeout: 20000}, (err, stdout) => {
            // smartctl's exit status is a bit mask and is non-zero for many
            // healthy drives, so only the JSON decides.
            try {
                const smart = JSON.parse(stdout);
                resolve(smart.model_name ? smart : null);
            } catch {
                resolve(null);
            }
        });
    });
}

function rawAttr(smart, id) {
    const attr = smart?.ata_smart_attributes?.table?.find((a) => a.id === id);
    return attr ? Number(attr.raw?.value) || 0 : 0;
}

let smartCache = {at: 0, value: null};
let smartType = null;   // smartctl -d type that worked: '' (auto) or 'sat'
let lastLogged = null;  // last state written to the log, so only changes are logged

const LOG = '[mockStorageAPIClient]';
const RISK_NAMES = {1: 'SMART check failed', 3: 'reallocated sectors', 5: 'pending/uncorrectable sectors'};

async function querySmart(device) {
    if (smartType !== null) {
        const smart = await readSmart(device, smartType);
        if (smart) {
            return smart;
        }
    }
    // Auto-detect first; USB-SATA bridges usually need -d sat.
    for (const type of ['', 'sat']) {
        const smart = await readSmart(device, type);
        if (smart) {
            smartType = type;
            return smart;
        }
    }
    return null;
}

// Log only when the reported state changes, not on every refresh.
function logState(device, disk) {
    let state;
    let message;
    if (! disk) {
        state = 'placeholder';
        message = `${LOG} No SMART data from ${device} (tried auto and -d sat); showing placeholder disks`;
    } else {
        state = `${disk.status}:${disk.riskReasons.join(',')}`;
        const name = `${disk.smartInfo.model} (${disk.smartInfo.serial}) on ${device} via ${smartType ? `-d ${smartType}` : 'auto-detect'}`;
        if (disk.status === HEALTH.HEALTHY) {
            message = `${LOG} Reporting ${name}: healthy`;
        } else {
            const reasons = disk.riskReasons.map((r) => RISK_NAMES[r] || r).join(', ');
            message = `${LOG} Reporting ${name}: ${disk.status === HEALTH.BROKEN ? 'BROKEN' : 'AT RISK'} (${reasons})`;
        }
    }
    if (state === lastLogged) {
        return;
    }
    lastLogged = state;
    if (! disk || disk.status !== HEALTH.HEALTHY) {
        console.warn(message);
    } else {
        console.log(message);
    }
}

// Returns null when the drive's SMART data can't be read.
async function getRealDisk() {
    if (Date.now() - smartCache.at < SMART_CACHE_MS) {
        return smartCache.value;
    }

    const device = storageDiskDevice();
    const smart = await querySmart(device);

    if (! smart) {
        // Drive asleep or query failed: keep the last real reading, if any.
        smartCache.at = Date.now();
        if (! smartCache.value) {
            logState(device, null);
        }
        return smartCache.value;
    }

    const space = await getSrvSpace();
    const passed = smart.smart_status?.passed !== false;
    const badSectors = rawAttr(smart, 5);                         // Reallocated_Sector_Ct
    const pending = rawAttr(smart, 197);                          // Current_Pending_Sector
    const uncorrectable = Math.max(rawAttr(smart, 198), pending); // Offline_Uncorrectable

    const riskReasons = [];
    if (! passed) riskReasons.push(RISK.SMART_CHECK_FAILED);
    if (badSectors > 0) riskReasons.push(RISK.TOO_MANY_BAD_SECTORS);
    if (uncorrectable > 0) riskReasons.push(RISK.TOO_MANY_UNCORRECTABLE_SECTORS);

    const value = {
        device,
        status: ! passed ? HEALTH.BROKEN : (riskReasons.length ? HEALTH.AT_RISK : HEALTH.HEALTHY),
        riskReasons,
        smartInfo: {
            model: smart.model_name,
            serial: smart.serial_number || '',
            firmware: smart.firmware_version || '',
            sizeBytes: smart.user_capacity?.bytes || space.totalBytes,
            rpm: Number(smart.rotation_rate) || 0,
            sata: smart.sata_version?.string || '',
            ata: smart.ata_version?.string || '',
        },
        smartAttr: {
            passed,
            temperature: smart.temperature?.current || 0,
            powerOnHours: smart.power_on_time?.hours || 0,
            errorLog: smart.ata_smart_error_log?.summary?.count || 0,
            readErrors: rawAttr(smart, 1),
            uncorrectable,
            badSectors,
        },
    };
    smartCache = {at: Date.now(), value};
    logState(device, value);
    return value;
}

function diskSlot(index, disk) {
    const ssd = disk.smartInfo.rpm === 0 && disk.smartInfo.serial !== '';
    return {
        index,
        state: 3, // SlotState.SLOT_STATE_PRESENT
        disk: {
            device: disk.device,
            status: disk.status,
            info: {
                smartInfo: {
                    type: ssd ? 2 : 1,  // DiskType: 1 = HDD, 2 = SSD
                    protocol: 1,        // DiskProtocol.DISK_PROTOCOL_SATA
                    sectorFormat: 2,    // DiskSectorFormat.DISK_SECTOR_FORMAT_512N
                    firmware: disk.smartInfo.firmware,
                    model: disk.smartInfo.model,
                    serial: disk.smartInfo.serial,
                    sizeBytes: disk.smartInfo.sizeBytes,
                    ...(ssd ? {} : {hdd: {rpm: disk.smartInfo.rpm}}),
                    sata: {version: disk.smartInfo.sata, ataVersion: disk.smartInfo.ata},
                },
                smartAttr: {
                    smartSelfAssessment: disk.smartAttr.passed,
                    temperatureCelsius: disk.smartAttr.temperature,
                    powerOnHours: disk.smartAttr.powerOnHours,
                    failedSmartRequestCount: 0,
                    smartErrorLogCount: disk.smartAttr.errorLog,
                    readErrorRate: disk.smartAttr.readErrors,
                    uncorrectableSectorCount: disk.smartAttr.uncorrectable,
                    hdd: {badSectorCount: disk.smartAttr.badSectors},
                },
                raidState: 2,       // DiskRaidState.DISK_RAID_STATE_ACTIVE
                assignmentState: 3, // DiskAssignmentState.DISK_ASSIGNMENT_STATE_ASSIGNED
                abnormalInfo: {
                    riskReasonsList: disk.riskReasons,
                    incompatibleReasonsList: [],
                },
            },
            stats: {},
            identifier: {byId: `${disk.smartInfo.model}_${disk.smartInfo.serial}`.replace(/\s+/g, '_')},
        },
    };
}

function secondSlot(disk) {
    if (SECOND_SLOT === 'placeholder') {
        const slot = diskSlot(2, {
            ...disk,
            device: '/dev/sdb',
            riskReasons: [],
            status: HEALTH.HEALTHY,
            smartInfo: {...disk.smartInfo, model: 'Virtual mirror (not a real disk)', serial: 'VIRTUAL'},
        });
        return slot;
    }
    return {index: 2, state: 1}; // SlotState.SLOT_STATE_EMPTY_SLOT
}

// Helper to mimic gRPC response format
class MockGrpcResponse {
    constructor(data) {
        this._data = data;
    }

    toObject() {
        return this._data;
    }
}

// How often streams built from a data function re-send, like the real ustate
// server-streaming calls. Without this, usage freezes at unifi-core startup.
const REFRESH_INTERVAL_MS = 30000;

// Mimics a gRPC ReadableStream. `data` is an object, a Promise, or a function
// returning either; a function is called again every REFRESH_INTERVAL_MS.
class MockGrpcStream extends EventEmitter {
    constructor(methodName, data) {
        super();
        this.methodName = methodName;
        this.cancelled = false;
        this.timer = null;

        const send = () => {
            // Resolve immediately or once the system command finishes
            Promise.resolve(typeof data === 'function' ? data() : data)
                .then((value) => {
                    this.emitData(value);
                })
                .catch((err) => {
                    this.emitError(err);
                });
        };

        send();
        if (typeof data === 'function') {
            this.timer = setInterval(send, REFRESH_INTERVAL_MS);
            this.timer.unref?.();
        }
    }

    cancel() {
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        if (! this.cancelled) {
            this.cancelled = true;
            this.emit('close');
            this.emit('cancelled');
        }
    }

    getPeer() {
        return '127.0.0.1:50051';
    }

    emitData(data) {
        if (! this.cancelled) {
            this.emit('data', new MockGrpcResponse(data));
        }
    }

    emitError(err) {
        if (! this.cancelled) {
            this.emit('error', err);
        }
    }
}

export class StorageAPIClient {
    constructor(address, credentials, options) {
        this.address = address;
        this.credentials = credentials;
        this.options = options;
        this.activeStreams = new Map();
    }

    _createStream(methodName, defaultData) {
        const stream = new MockGrpcStream(methodName, defaultData);
        this.activeStreams.set(methodName, stream);
        stream.on('close', () => this.activeStreams.delete(methodName));
        return stream;
    }

    // --- Mocked gRPC Endpoints ---

    spaceState(request) {
        const dataPromise = () => getSrvSpace().then((space) => ({
            spaceList: [
                {
                    device: 'md3',
                    type: 1,  // SpaceType.SPACE_TYPE_DATA -> "data"
                    state: 2, // SpaceState.SPACE_STATE_HEALTHY -> "healthy"
                    info: {
                        filesystem: {
                            uuid: 'a8ca30a1-8742-45e0-a9fe-a901f4c7be21',
                            type: 1,        // FilesystemType.FILESYSTEM_TYPE_EXT4 -> "EXT4"
                            mountPoint: '/srv',
                            mountStatus: 1, // FilesystemMountStatus.FILESYSTEM_MOUNT_STATUS_MOUNTED -> "MOUNTED"
                            totalBytes: space.totalBytes,
                            usedBytes: space.usedBytes,
                            systemReservedBytes: Math.round(space.totalBytes * 0.01) // 1% reserved
                        },
                        raidList: [
                            {
                                device: 'md3',
                                state: 1, // RaidState.RAID_STATE_HEALTHY -> "HEALTHY"
                                info: {
                                    uuid: 'raid-uuid-12345',
                                    syncAction: 1, // RaidSyncAction.RAID_SYNC_ACTION_NONE -> "NONE"
                                    currentLevel: 1, // RaidLevel.RAID_LEVEL_1 -> "1" (RAID 1)
                                    configuredLevel: 1,
                                    expectedParityCount: 1,
                                    sizeKilobytes: Math.round(space.totalBytes / 1024),
                                    actionProgressPercent: 100,
                                    actionCompleteEstimateSeconds: 0
                                },
                                members: {
                                    expectedCount: 2,
                                    maxConfiguredCount: 2,
                                    namesList: ['sda', 'sdb'],
                                    size: space.totalBytes
                                }
                            }
                        ],
                        pool: null,
                        cache: null,
                        issuesList: []
                    }
                }
            ]
        }));

        return this._createStream('spaceState', dataPromise);
    }

    diskState(request) {
        const dataPromise = () => getRealDisk().then((disk) => {
            if (! disk) {
                return getSrvSpace().then(fakeDiskSlots);
            }
            return {slotList: [diskSlot(1, disk), secondSlot(disk)]};
        });

        return this._createStream('diskState', dataPromise);
    }

    flashState(request) {
        return this._createStream('flashState', {
            slotList: [
                {
                    index: 0,
                    state: 3,
                    disk: {
                        device: '/dev/mmcblk0',
                        status: 1,
                        info: {
                            smartInfo: {
                                type: 2,
                                protocol: 2,
                                sectorFormat: 2,
                                firmware: 'EMMC-1.0',
                                model: 'eMMC 16GB',
                                serial: 'EMMC-SERIAL-0',
                                sizeBytes: 16000000000,
                                sata: null
                            },
                            smartAttr: {
                                ssd: {lifespanPercent: 98},
                                powerOnHours: 42000,
                                temperatureCelsius: 38
                            },
                            raidState: 1,
                            assignmentState: 3,
                            abnormalInfo: null
                        }
                    }
                }
            ]
        });
    }

    cacheSlotState(request) {
        return this._createStream('cacheSlotState', {slotList: []});
    }

    storageSettings(request) {
        return this._createStream('storageSettings', {
            setting: {
                mode: 1,
                global: {
                    raid: {
                        level: 1,
                        useRaidHotSpare: {value: false}
                    },
                    enclosureSettingOverridesList: []
                }
            }
        });
    }

    sDCardState(request) {
        return this._createStream('sDCardState', {
            slotList: [
                {
                    index: 1,
                    state: 3,
                    sdcard: {
                        status: 1,
                        info: {
                            sizeBytes: 128000000000,
                            notSupportedReasonsList: []
                        }
                    }
                }
            ]
        });
    }
}
