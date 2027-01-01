import {test} from 'node:test';
import assert from 'node:assert/strict';
import {desktopPolicy,canRegisterLogin} from '../../platform/runtime/desktop.mjs';
import {platformReport} from '../../platform/runtime/report.mjs';

test('desktop and server agree about login support on every target and never opt in a legacy installation',()=>{
  for(const platform of ['win32','darwin','linux','other','__proto__']){
    const policy=desktopPolicy(platform);
    assert.ok(Object.isFrozen(policy));
    for(const kind of ['standard','portable','separate']){
      const report=platformReport({platform,env:{},kind});
      assert.equal(report.system,policy.system);
      assert.equal(report.desktop,policy.status);
      assert.equal(report.login==='desktop',canRegisterLogin(kind,platform));
      assert.equal(canRegisterLogin(kind,platform),platform==='win32'&&kind==='separate');
    }
  }
});
test('native data roots stay separate and the macOS tray keeps native menu behavior',()=>{
  const env={LOCALAPPDATA:'D:\User',XDG_CONFIG_HOME:'/xdg'};
  const windows=desktopPolicy('win32'),linux=desktopPolicy('linux'),mac=desktopPolicy('darwin');
  assert.equal(windows.dataHome(env,'appData'),env.LOCALAPPDATA);
  assert.equal(windows.profileKey('Profile'),windows.profileKey('profile'));
  assert.equal(linux.dataHome(env,'appData'),env.XDG_CONFIG_HOME);
  assert.equal(linux.dataHome({XDG_CONFIG_HOME:'relative'},'/home/test/.config'),'/home/test/.config');
  assert.notEqual(linux.profileKey('Profile'),linux.profileKey('profile'));
  assert.equal(mac.dataHome(env,'appData'),'appData');
  assert.deepEqual([mac.applicationMenu,mac.showOnTrayClick,mac.traySize],[true,false,20]);
});
