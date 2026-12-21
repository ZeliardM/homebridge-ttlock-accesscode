import type { Characteristic, CharacteristicValue } from 'homebridge';

import type { CharacteristicDescriptor, DescriptorContext } from './deviceTypes.js';

export function buildLockDescriptors(
  C: typeof Characteristic,
  setTarget: (value: number | CharacteristicValue, context: DescriptorContext) => Promise<boolean | void>,
): CharacteristicDescriptor[] {
  // LockTargetState only accepts SECURED or UNSECURED; the current state can also be JAMMED or UNKNOWN
  const targetFromState = (state: number | undefined) =>
    state === C.LockTargetState.UNSECURED ? C.LockTargetState.UNSECURED : C.LockTargetState.SECURED;
  return [
    {
      type: C.LockCurrentState,
      name: 'LockCurrentState',
      writable: false,
      syncGroup: 'lockState',
      syncHomeKitValueAfterSet: true,
      // A lock whose state has not been read is not shown as locked
      getInitial: context => context.device.state ?? C.LockCurrentState.UNKNOWN,
      getCurrent: context => context.device.state ?? C.LockCurrentState.UNKNOWN,
    },
    {
      type: C.LockTargetState,
      name: 'LockTargetState',
      writable: true,
      syncGroup: 'lockState',
      syncHomeKitValueAfterSet: true,
      getInitial: context => targetFromState(context.device.state),
      getCurrent: context => targetFromState(context.device.state),
      applySetInBackground: true,
      describeSet: value => Number(value) === C.LockTargetState.SECURED ? 'lock' : 'unlock',
      applySet: async (value, context) => {
        const applied = await setTarget(Number(value), context);
        if (applied === false) {
          return;
        }
        context.device.state = Number(value);
      },
    },
  ];
}

export function buildBatteryDescriptors(C: typeof Characteristic): CharacteristicDescriptor[] {
  return [
    {
      type: C.BatteryLevel,
      name: 'BatteryLevel',
      writable: false,
      getInitial: context => context.device.battery ?? 100,
      getCurrent: context => context.device.battery ?? 100,
    },
    {
      type: C.StatusLowBattery,
      name: 'StatusLowBattery',
      writable: false,
      getInitial: context => {
        return (context.device.battery < 20)
          ? C.StatusLowBattery.BATTERY_LEVEL_LOW
          : C.StatusLowBattery.BATTERY_LEVEL_NORMAL;
      },
      getCurrent: context => {
        return (context.device.battery < 20)
          ? C.StatusLowBattery.BATTERY_LEVEL_LOW
          : C.StatusLowBattery.BATTERY_LEVEL_NORMAL;
      },
    },
  ];
}
