import type { API, Service, WithUUID } from 'homebridge';

import HomeKitDevice from './baseDevice.js';
import { LOCK_COMMAND_TIME_LIMIT_MS } from './deviceManager.js';
import { TTLockApiError, TTLockApiErrorCategory } from '../api/ttlockApi.js';
import {
  buildBatteryDescriptors,
  buildLockDescriptors,
} from './descriptorHelpers.js';
import type TTLockAccessCodePlatform from '../platform.js';
import type { CharacteristicDescriptor, Lock, Passcode, SysInfo, TTLockDevice } from './deviceTypes.js';

// HAP-NodeJS's AccessCodeManagement, which Homebridge hands to plugins in api.hap without its types
type AccessCodeManagement = InstanceType<API['hap']['AccessCodeManagement']>;
type StoredAccessCode = ReturnType<AccessCodeManagement['getAccessCodes']>[number];
type AccessCodeResponseStatus = API['hap']['AccessCodeResponseStatus'][keyof API['hap']['AccessCodeResponseStatus']];
type AccessCodeAddResult = { identifier: number } | { status: AccessCodeResponseStatus };

// TTLock keyboardPwdType values of the codes HomeKit is shown; codes added from HomeKit are permanent
const PERMANENT_PASSCODE_TYPE = 2;
const PERIOD_PASSCODE_TYPE = 3;

// What the Home app is told the lock takes: codes of 6 to 9 digits, and at most 10 of them
const ACCESS_CODE_MINIMUM_LENGTH = 6;
const ACCESS_CODE_MAXIMUM_LENGTH = 9;
const MAXIMUM_ACCESS_CODES = 10;

export default class HomeKitDeviceLock extends HomeKitDevice {
  // Handles the AccessCode service and answers the Home app. Its delegate (setupAccessCodes) makes each change on the
  // lock through TTLock first; it is called for one write at a time.
  private accessCodes: AccessCodeManagement | undefined;

  constructor(
    platform: TTLockAccessCodePlatform,
    public ttlockDevice: Lock,
  ) {
    // From api.hap: HAP's categories are values at runtime, and a plugin must not load Homebridge itself
    super(platform, ttlockDevice, platform.api.hap.Categories.DOOR_LOCK, 'DOOR_LOCK');
    this.setupServices();
    if (ttlockDevice.feature_info.passcode) {
      // Now, from the list discovery just read, rather than when HomeKit first asks: a later discovery may read the
      // list in another order, and the first identifiers come from the order
      if (Array.isArray(ttlockDevice.sys_info.passcodes)) {
        this.syncPasscodeIdentifiers(ttlockDevice.sys_info.passcodes, ttlockDevice.sys_info.passcode_list_length);
      }
      this.setupAccessCodes();
    }
  }

  public async initialize(): Promise<void> {
    await this.startPolling();
  }

  protected getServiceTypes(): WithUUID<typeof Service>[] {
    return [this.platform.Service.LockMechanism, this.platform.Service.Battery];
  }

  protected buildDescriptors(service: Service): CharacteristicDescriptor[] {
    const C = this.platform.Characteristic;
    if (service.UUID === this.platform.Service.LockMechanism.UUID) {
      return buildLockDescriptors(
        C,
        async (value, context) => {
          const action = Number(value) === C.LockTargetState.SECURED ? 'lock' : 'unlock';
          try {
            await this.deviceManager!.controlDevice(context.device.device_id, 'state', value);
          } catch (error) {
            // It waited too long (behind a poll or another request) to be sure the lock would not move late
            if (error instanceof TTLockApiError && error.category === TTLockApiErrorCategory.DeadlineExpired) {
              this.log.warn(
                `Did not send ${action} to ${context.alias}: it could no longer finish within ` +
                `${LOCK_COMMAND_TIME_LIMIT_MS / 1000}s of the request`,
              );
              return false;
            }
            throw error;
          }
          // TTLock carried the command out through the gateway, so the lock answers again even if its last polls
          // did not; HomeKit stops showing No Response without waiting for the next poll
          this.markDeviceReachable();
          return true;
        },
      );
    }
    if (service.UUID === this.platform.Service.Battery.UUID) {
      return buildBatteryDescriptors(C);
    }
    return [];
  }

  // HAP-NodeJS reads each write to the AccessCode service, checks it against the codes it holds and answers the Home
  // app. The delegate makes each add, change and remove on the lock before it is answered. Each call gets a signal
  // that aborts once HAP-NodeJS stops waiting (9 s): nothing is sent after that, and a request already sent is left
  // to finish, HAP-NodeJS recording a late success.
  private setupAccessCodes(): void {
    // A cached accessory has the service already; it is handed over, so no second one is added
    const service = this.homebridgeAccessory.getService(this.platform.Service.AccessCode) ??
      this.addService(this.platform.Service.AccessCode, this.name);
    this.accessCodes = new this.platform.api.hap.AccessCodeManagement({
      minimumLength: ACCESS_CODE_MINIMUM_LENGTH,
      maximumLength: ACCESS_CODE_MAXIMUM_LENGTH,
      maximumAccessCodes: MAXIMUM_ACCESS_CODES,
      accessCodes: this.storedAccessCodes() ?? [],
      service,
      delegate: {
        prepareRequest: async (operation, signal) => await this.prepareAccessCodeRequest(operation, signal),
        handleAddRequest: async (accessCode, signal) => await this.addAccessCode(accessCode, signal),
        handleUpdateRequest: async (identifier, accessCode, signal) => await this.changeAccessCode(identifier, accessCode, signal),
        handleRemoveRequest: async (identifier, signal) => await this.removeAccessCode(identifier, signal),
      },
    });
  }

  // HAP-NodeJS stops handling the AccessCode service. A write still waiting for the lock or its gateway is answered at
  // once and not sent.
  protected releaseServices(): void {
    this.accessCodes?.destroy();
    this.accessCodes = undefined;
  }

  // Picks up codes changed in the TTLock app, when discovery read them (see the base class)
  public updateFromDiscovery(device: TTLockDevice, discoveryStartedAt: number): void {
    const before = this.ttlockDevice.sys_info.passcodes;
    super.updateFromDiscovery(device, discoveryStartedAt);
    const passcodes = this.ttlockDevice.sys_info.passcodes;
    if (passcodes !== before && Array.isArray(passcodes)) {
      this.syncPasscodeIdentifiers(passcodes, this.ttlockDevice.sys_info.passcode_list_length);
      this.publishAccessCodes();
    }
  }

  // The codes HAP-NodeJS answers the Home app with: the usable codes on the lock, each under its identifier.
  // Undefined while the list has not been read.
  private storedAccessCodes(): StoredAccessCode[] | undefined {
    const passcodes = this.ttlockDevice.sys_info.passcodes;
    if (!Array.isArray(passcodes)) {
      return undefined;
    }
    const identifiers = this.homebridgeAccessory.context.passcodeIdentifiers ?? {};
    return this.usablePasscodes(passcodes).flatMap(passcode => {
      const identifier = identifiers[passcode.passcode_id];
      return identifier === undefined ? [] : [{ identifier, accessCode: passcode.passcode }];
    });
  }

  // Hands HAP-NodeJS the codes on the lock as they are now, for changes the Home app did not make: in the TTLock app,
  // seen by reading the list again, or period codes that started or ended. Configuration State goes up when they
  // differ, so the Home app reads them again. Nothing while the list has not been read: the codes HAP-NodeJS holds are
  // kept until it is.
  private publishAccessCodes(): void {
    const accessCodes = this.storedAccessCodes();
    if (accessCodes) {
      this.accessCodes?.setAccessCodes(accessCodes);
    }
  }

  // Called at each write's turn, before HAP-NodeJS handles it: the list is read if it is not known, and HAP-NodeJS is
  // handed the codes as they are now. A list or read write is then answered from them, with no other request.
  private async prepareAccessCodeRequest(operation: number, signal: AbortSignal): Promise<void> {
    if (!Array.isArray(this.ttlockDevice.sys_info.passcodes)) {
      await this.runAccessCodeWrite('access code list read', signal, async device => {
        await this.ensurePasscodesLoaded(device, signal);
      });
    }
    const passcodes = this.ttlockDevice.sys_info.passcodes ?? [];
    const hidden = passcodes.length - this.usablePasscodes(passcodes).length;
    if (operation === this.platform.api.hap.AccessCodeOperation.LIST && hidden > 0) {
      this.log.debug(`Not showing ${hidden} access code(s) on ${this.name} that are not permanent or not valid now`);
    }
    this.publishAccessCodes();
  }

  // Runs an access-code write as the lock's other HomeKit writes run (see runWrite). A failure is logged here and
  // answers the Home app as No Response; a HAP status is answered as it is.
  private async runAccessCodeWrite<T>(what: string, signal: AbortSignal, write: (device: SysInfo) => Promise<T>): Promise<T> {
    try {
      return await this.runWrite(what, async () => await write(this.ttlockDevice.sys_info), signal);
    } catch (error) {
      if (error instanceof this.platform.api.hap.HapStatusError) {
        throw error;
      }
      this.logAccessCodeFailure(what, error);
      throw this.communicationFailure();
    }
  }

  private logAccessCodeFailure(what: string, error: unknown): void {
    if (this.shouldSkipUpdate()) {
      this.log.debug(`Not sending the ${what}: the lock was removed or Homebridge is shutting down`);
    } else if (error instanceof TTLockApiError && error.category === TTLockApiErrorCategory.DeadlineExpired) {
      this.log.warn(`Did not send the ${what} to TTLock: HomeKit had stopped waiting for it`);
    } else if (error instanceof TTLockApiError) {
      // TTLock's answer in one line, no stack trace; only at debug when the request has logged it already
      const message = `The ${what} failed: ${error.message}`;
      if (error.wasLogged) {
        this.log.debug(message);
      } else {
        this.log.warn(message);
      }
    } else if (error instanceof Error) {
      this.log.error(`The ${what} failed`, error);
    } else {
      // Something a library threw that is not an Error: only its message, never the object and what it holds
      this.log.error(`The ${what} failed: ${String((error as { message?: unknown } | null | undefined)?.message ?? error)}`);
    }
  }

  private async ensurePasscodesLoaded(device: SysInfo, signal?: AbortSignal): Promise<Passcode[]> {
    if (!Array.isArray(device.passcodes)) {
      return await this.refreshPasscodes(device, signal);
    }
    return device.passcodes;
  }

  // signal: left out to read the list whatever HomeKit is waiting for, as after a change that failed
  private async refreshPasscodes(device: SysInfo, signal?: AbortSignal): Promise<Passcode[]> {
    const { passcodes, listLength } = await this.deviceManager!.getPasscodes(device.device_id, signal);
    device.passcode_list_length = listLength;
    this.setCachedPasscodes(device, passcodes);
    this.publishAccessCodes();
    return passcodes;
  }

  // HAP-NodeJS records the changes the Home app makes itself, so a change confirmed by TTLock is not published
  private setCachedPasscodes(device: SysInfo, passcodes: Passcode[]): void {
    device.passcodes = passcodes;
    this.syncPasscodeIdentifiers(passcodes, device.passcode_list_length);
  }

  // HomeKit keeps the identifier it was given for each access code and later reads and removes codes by it, so an
  // identifier stays with its code and is never given to another one, even after that code is gone. Saved with the
  // accessory, by TTLock passcode id. listLength: how many entries TTLock's list had, counting the ones left out.
  private syncPasscodeIdentifiers(passcodes: Passcode[], listLength: number | undefined): void {
    const context = this.homebridgeAccessory.context;
    let identifiers = context.passcodeIdentifiers;
    let changed = false;
    // Identifiers the Home app may still hold for entries that are now left out
    let reserved = 0;
    if (!identifiers) {
      // Earlier versions used the position in TTLock's list, counting the entries that are now left out; starting
      // from it keeps the identifiers the Home app has. A code with no position (one just added) gets a new number
      // below, so no two codes share one. New codes start after the whole list, so they do not get the identifier
      // of an entry left out at its end either, even when every entry is left out.
      const seeded: Record<string, number> = {};
      for (const passcode of passcodes) {
        if (passcode.list_position !== undefined) {
          seeded[passcode.passcode_id] ??= passcode.list_position;
        }
      }
      reserved = listLength ?? 0;
      identifiers = seeded;
      changed = true;
    }
    let next = Math.max(
      context.nextPasscodeIdentifier ?? 0,
      reserved,
      ...Object.values(identifiers).map(identifier => identifier + 1),
    );
    const listed = new Set(passcodes.map(passcode => passcode.passcode_id));
    for (const passcodeId of Object.keys(identifiers)) {
      if (!listed.has(passcodeId)) {
        delete identifiers[passcodeId];
        changed = true;
      }
    }
    for (const passcode of passcodes) {
      if (identifiers[passcode.passcode_id] === undefined) {
        identifiers[passcode.passcode_id] = next++;
        changed = true;
      }
    }
    if (changed || context.nextPasscodeIdentifier !== next) {
      context.passcodeIdentifiers = identifiers;
      context.nextPasscodeIdentifier = next;
      this.platform.api.updatePlatformAccessories([this.homebridgeAccessory]);
    }
  }

  // Whether a failed add, change or delete may still have changed the lock's codes (it got no answer, or no readable
  // one), or may have failed because the cached list is out of date (TTLock turned down a code it already has, or one
  // already deleted). Not when TTLock never got it, or turned it away before acting on it.
  private passcodesMayHaveChanged(error: unknown): boolean {
    if (!(error instanceof TTLockApiError)) {
      return true;
    }
    if (error.networkFailure === 'notSent' || error.networkFailure === 'tls' || error.gatewayTransient) {
      return false;
    }
    switch (error.category) {
      case TTLockApiErrorCategory.AuthExpired:
      case TTLockApiErrorCategory.AuthInvalid:
      case TTLockApiErrorCategory.BudgetExhausted:
      case TTLockApiErrorCategory.DeadlineExpired:
      case TTLockApiErrorCategory.GatewayOffline:
      case TTLockApiErrorCategory.RateLimited:
        return false;
      default:
        return true;
    }
  }

  // After a failed add, change or delete, read the list again: it says whether the change took effect, and hands
  // HAP-NodeJS the codes as they are. Undefined when the codes cannot have changed, or the list could not be read; the
  // cache is then dropped, so the next request reads the list. Read even once HomeKit has stopped waiting.
  private async recheckPasscodes(device: SysInfo, error: unknown): Promise<Passcode[] | undefined> {
    if (!this.passcodesMayHaveChanged(error)) {
      return undefined;
    }
    this.log.debug(`Reading the access codes on ${this.name} again to see whether the change took effect`);
    try {
      return await this.refreshPasscodes(device);
    } catch (refreshError) {
      delete device.passcodes;
      this.log.debug(
        `Could not read the access codes on ${this.name} again: ` +
        `${refreshError instanceof Error ? refreshError.message : String(refreshError)}`,
      );
      return undefined;
    }
  }

  // Every list is synced when it is cached, so every listed code has an identifier
  private getPasscodeIdentifier(passcode: Passcode): number {
    const identifier = this.homebridgeAccessory.context.passcodeIdentifiers?.[passcode.passcode_id];
    if (identifier === undefined) {
      throw new Error(`Passcode id ${passcode.passcode_id} has no HomeKit identifier`);
    }
    return identifier;
  }

  // Only by the saved identifier, never by position. Any code TTLock lists: HomeKit may have been shown it before it
  // ended, and may still change or remove it.
  private findPasscodeByIdentifier(passcodes: Passcode[], identifier: number): Passcode | undefined {
    const identifiers = this.homebridgeAccessory.context.passcodeIdentifiers ?? {};
    return passcodes.find(passcode => identifiers[passcode.passcode_id] === identifier);
  }

  // A code the lock holds that HomeKit is not shown, so nothing there tells why TTLock turned the new one down
  private warnOfHiddenCode(passcodes: Passcode[], accessCode: string, change: string): boolean {
    const hidden = passcodes.find(existing => existing.passcode === accessCode);
    if (!hidden) {
      return false;
    }
    this.log.warn(
      `The code to ${change} is already on ${this.name} as passcode id ${hidden.passcode_id}, which is not permanent ` +
      `or not valid now; remove it in the TTLock app to ${change} the code from HomeKit`,
    );
    return true;
  }

  // A HomeKit access code opens the lock whenever it is entered, so HomeKit is shown only codes that do: permanent
  // codes, and period codes within their period. One-time, cyclic and erase codes, and period codes that have not
  // started or have ended, stay on the lock but are not shown. A code TTLock gives no type for is shown, as before.
  private usablePasscodes(passcodes: Passcode[]): Passcode[] {
    const now = Date.now();
    return passcodes.filter(passcode => {
      switch (passcode.type) {
        case undefined:
        case PERMANENT_PASSCODE_TYPE:
          return true;
        case PERIOD_PASSCODE_TYPE:
          return (!passcode.start_date || passcode.start_date <= now) &&
            (!passcode.end_date || passcode.end_date > now);
        default:
          return false;
      }
    });
  }

  // HAP-NodeJS has checked the code: within the lock's limits, and not one of the codes it holds. An add that may
  // have reached TTLock is not sent again, because TTLock may have applied it; the list says whether it did.
  private async addAccessCode(accessCode: string, signal: AbortSignal): Promise<AccessCodeAddResult> {
    return await this.runAccessCodeWrite('access code add', signal, async (device): Promise<AccessCodeAddResult> => {
      const { AccessCodeResponseStatus } = this.platform.api.hap;
      const passcodes = await this.ensurePasscodesLoaded(device, signal);
      this.log.info(`Adding a new passcode to ${this.name}`);
      let passcodeId: string;
      try {
        const added = await this.deviceManager!.addPasscode(device.device_id, accessCode, signal);
        if (typeof added.keyboardPwdId !== 'number' && typeof added.keyboardPwdId !== 'string') {
          throw new TTLockApiError(
            'TTLock did not say which passcode id it added',
            TTLockApiErrorCategory.InvalidResponse,
            false,
            'keyboardPwd/add',
          );
        }
        passcodeId = String(added.keyboardPwdId);
      } catch (error) {
        const sameCode = (await this.recheckPasscodes(device, error))?.filter(existing => existing.passcode === accessCode);
        const passcode = sameCode && this.usablePasscodes(sameCode)[0];
        if (passcode) {
          this.log.info(
            `The passcode is on ${this.name} as passcode id ${passcode.passcode_id}, although TTLock did not confirm the add`,
          );
          return { identifier: this.getPasscodeIdentifier(passcode) };
        }
        if (sameCode && this.warnOfHiddenCode(sameCode, accessCode, 'add')) {
          return { status: AccessCodeResponseStatus.DUPLICATE };
        }
        throw error;
      }
      // TTLock's answer says what was added. Reading the list again would cost a call and time HomeKit is waiting for,
      // and if that read failed, an add that was done would be answered as failed.
      const passcode: Passcode = {
        passcode_id: passcodeId,
        lock_id: device.device_id,
        passcode: accessCode,
        type: PERMANENT_PASSCODE_TYPE,
      };
      this.setCachedPasscodes(device, [...(device.passcodes ?? passcodes), passcode]);
      this.log.info(`Added passcode id ${passcodeId} to ${this.name}`);
      return { identifier: this.getPasscodeIdentifier(passcode) };
    });
  }

  // HAP-NodeJS has checked the change: a code it holds, and a new code within the lock's limits that no other code it
  // holds has. TTLock changes the code in place, keeping its passcode id and so its identifier. Like an add, a change
  // that may have reached TTLock is not sent again; the list says whether it took effect.
  private async changeAccessCode(identifier: number, accessCode: string, signal: AbortSignal): Promise<AccessCodeResponseStatus> {
    return await this.runAccessCodeWrite('access code change', signal, async device => {
      const { AccessCodeResponseStatus } = this.platform.api.hap;
      const passcodes = await this.ensurePasscodesLoaded(device, signal);
      const passcode = this.findPasscodeByIdentifier(passcodes, identifier);
      if (!passcode) {
        // Deleted in the TTLock app since HAP-NodeJS was handed the codes
        this.log.debug(`Passcode identifier ${identifier} is no longer on ${this.name}; nothing to change`);
        this.publishAccessCodes();
        return AccessCodeResponseStatus.DOES_NOT_EXIST;
      }
      this.log.info(`Changing passcode id ${passcode.passcode_id} on ${this.name}`);
      try {
        await this.deviceManager!.changePasscode(device.device_id, passcode.passcode_id, accessCode, signal);
      } catch (error) {
        const listed = await this.recheckPasscodes(device, error);
        if (!listed) {
          throw error;
        }
        const now = listed.find(existing => existing.passcode_id === passcode.passcode_id);
        if (!now) {
          this.log.info(`Passcode id ${passcode.passcode_id} is no longer on ${this.name}; it was not changed`);
          return AccessCodeResponseStatus.DOES_NOT_EXIST;
        }
        if (now.passcode === accessCode) {
          this.log.info(
            `Passcode id ${passcode.passcode_id} on ${this.name} has the new code, although TTLock did not confirm the change`,
          );
          return AccessCodeResponseStatus.SUCCESS;
        }
        const others = listed.filter(existing => existing.passcode_id !== passcode.passcode_id);
        if (this.warnOfHiddenCode(others, accessCode, 'change to')) {
          return AccessCodeResponseStatus.DUPLICATE;
        }
        throw error;
      }
      this.setCachedPasscodes(
        device,
        (device.passcodes ?? passcodes).map(existing =>
          existing.passcode_id === passcode.passcode_id ? { ...existing, passcode: accessCode } : existing),
      );
      this.log.info(`Changed passcode id ${passcode.passcode_id} on ${this.name}`);
      return AccessCodeResponseStatus.SUCCESS;
    });
  }

  // HAP-NodeJS has checked that it holds the code. Like an add, a delete that may have reached TTLock is not sent
  // again; the list says whether it took effect.
  private async removeAccessCode(identifier: number, signal: AbortSignal): Promise<AccessCodeResponseStatus> {
    return await this.runAccessCodeWrite('access code remove', signal, async device => {
      const { AccessCodeResponseStatus } = this.platform.api.hap;
      const passcodes = await this.ensurePasscodesLoaded(device, signal);
      const passcode = this.findPasscodeByIdentifier(passcodes, identifier);
      if (!passcode) {
        // Already gone: deleted in the TTLock app since HAP-NodeJS was handed the codes
        this.log.debug(`Passcode identifier ${identifier} is no longer on ${this.name}; nothing to delete for it`);
        return AccessCodeResponseStatus.SUCCESS;
      }
      this.log.info(`Deleting passcode id ${passcode.passcode_id} on ${this.name}`);
      try {
        await this.deviceManager!.deletePasscode(device.device_id, passcode.passcode_id, signal);
      } catch (error) {
        const listed = await this.recheckPasscodes(device, error);
        if (!listed || listed.some(existing => existing.passcode_id === passcode.passcode_id)) {
          throw error;
        }
        this.log.info(
          `Passcode id ${passcode.passcode_id} is no longer on ${this.name}, although TTLock did not confirm the delete`,
        );
        return AccessCodeResponseStatus.SUCCESS;
      }
      // TTLock confirmed it; as after an add, the list is not read again
      this.setCachedPasscodes(
        device,
        (device.passcodes ?? passcodes).filter(existing => existing.passcode_id !== passcode.passcode_id),
      );
      this.log.info(`Deleted passcode id ${passcode.passcode_id} on ${this.name}`);
      return AccessCodeResponseStatus.SUCCESS;
    });
  }

  public identify(): void {
    this.log.info('identify');
  }
}
