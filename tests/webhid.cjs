const {readFileSync} = require("node:fs");
const {createServer} = require("node:http");
const {join} = require("node:path");
const {Script} = require("node:vm");

const html = readFileSync(join(__dirname,"..","index.html"),"utf8");
new Script(html.match(/<script>([\s\S]*?)<\/script>/)[1],{filename:"index.html"});

function browserTests() {
  const check = (value,text) => { if (!value) throw new Error(text); };
  function equal(actual,expected,text) {
    check(JSON.stringify(actual) === JSON.stringify(expected),text + ": " + JSON.stringify({actual,expected}));
  }
  const report = (reportId,reportCount) => ({reportId,items:[{reportSize:8,reportCount}]});
  const feature = {usagePage:0xff00,usage:1,featureReports:[report(6,519)]};
  const rfCollection = {usagePage:0xff02,usage:2,inputReports:[report(19,19)],outputReports:[report(19,19)],featureReports:[]};
  const memory = {
    cfg:new Uint8Array(128),colors:new Uint8Array(490),perKey:new Uint8Array(378),
    keys:[new Uint8Array(504),new Uint8Array(504)],bank:new Uint8Array(4096)
  };
  memory.cfg.set([1,3,4,2,0,1],5);
  memory.cfg[0x03] = 3;
  memory.cfg[0x18] = 20;
  memory.cfg.set([0x5a,0xa5],126);
  const wired = [], radio = [], requests = [], passed = [];
  const flags = {online:true,wrongModel:false,badReads:0,badAck:false,dropWrite:false};
  let models = [];
  const model = () => Uint8Array.from([3,0,0,0,0,flags.wrongModel ? 1 : 0x7f,0,1,0,0]);
  const macroPage = i => memory.bank.subarray(i*512,(i+1)*512);
  const pageMemory = (command,layer,index) => ({
    0x83:memory.keys[layer],0x84:memory.cfg,0x85:macroPage(index),0x86:memory.perKey,0x8a:memory.colors.subarray(0,420)
  })[command];
  function checkBackup() {
    check(JSON.parse(localStorage.getItem("rk-r75.recovery.v1"))?.kind === "blocks","backup persisted before report");
  }
  const USB = {
    vendorId:0x258a,productId:0x151,productName:"RK R75 USB",collections:[feature],opened:false,
    async open() { this.opened = true; },
    async close() { this.opened = false; },
    async sendFeatureReport(id,packet) {
      check(this.opened && id === 6 && packet.length === 519,"USB descriptor and report length");
      const [cmd,layer,profile,total,index,lo,hi] = packet;
      check(profile === 0 && total >= 1,"USB header");
      wired.push({cmd,layer,index});
      this.packet = packet.slice();
      if (cmd >= 0x80) return;
      checkBackup();
      const target = pageMemory(cmd|0x80,layer,index);
      check(target,"USB write opcode");
      if (!flags.dropWrite) target.set(packet.subarray(7,7+lo+(hi<<8)));
    },
    async receiveFeatureReport(id) {
      const [cmd,layer,,total,index] = this.packet;
      const data = cmd === 0x82 ? model() : pageMemory(cmd,layer,index);
      check(data && total === 1,"USB read opcode and page total");
      const result = new Uint8Array(520);
      result[0] = id;
      result.set(this.packet.subarray(0,7),1);
      result.set(data,8);
      return new DataView(result.buffer);
    }
  };
  const wireless = {
    vendorId:0x3554,collections:[rfCollection],opened:false,
    async open() { this.opened = true; },
    async close() { this.opened = false; },
    async sendReport(id,packet) {
      check(this.opened && id === 19 && packet.length === 19,"radio report descriptor and length");
      const [cmd,total,part,address,requestData] = packet;
      const checksum = bytes => (id+bytes.subarray(0,18).reduce((sum,value)=>sum+value,0)) & 255;
      const emit = bytes => this.dispatchEvent(Object.assign(new Event("inputreport"),{reportId:id,data:new DataView(bytes.buffer)}));
      check(packet[18] === checksum(packet),"radio outgoing checksum");
      radio.push({cmd,address,part,requestData});
      if (this.productId === 0xfa07 && cmd === 7) return; // The Bluetooth device has no receiver status reply.
      if ([1,2,3,4,9].includes(cmd)) {
        checkBackup();
        const target = ({1:memory.keys[address>>4],2:memory.perKey,3:macroPage(address>>4),4:memory.cfg,9:memory.colors})[cmd];
        const length = address & 15;
        check(total === Math.ceil(target.length/14) && length === Math.min(14,target.length-part*14),"radio write segmentation");
        if (flags.badAck) {
          const bad = packet.slice();
          bad[1] |= 0x80;
          bad[18] = checksum(bad);
          emit(bad);
          return;
        }
        if (!part) this.block = {cmd,part:0,address:address>>4,data:new Uint8Array(target.length)};
        check(this.block.cmd === cmd && this.block.part++ === part && this.block.address === address>>4,"radio write order");
        this.block.data.set(packet.subarray(4,4+length),part*14);
        if (part+1 === total && !flags.dropWrite) target.set(this.block.data);
        emit(packet.slice());
        return;
      }
      check(total === 1 && part === 0,"radio read request");
      if (cmd === 0x43) equal(requestData,2,"macro read selector");
      const source = ({
        7:Uint8Array.of(Number(flags.online)),5:model(),0x41:memory.keys[address>>4],0x42:memory.perKey,
        0x43:macroPage(address>>4),0x44:memory.cfg,0x49:memory.colors
      })[cmd];
      check(source,"radio read opcode");
      const count = Math.ceil(source.length/14);
      const corrupt = cmd === 0x42 && flags.badReads > 0;
      if (corrupt) flags.badReads--;
      for (let index=0; index<count; index++) {
        const chunk = source.subarray(index*14,(index+1)*14);
        const answer = new Uint8Array(19);
        answer.set([cmd,count,index,address|chunk.length]);
        answer.set(chunk,4);
        answer[18] = checksum(answer) ^ Number(corrupt && index === 0);
        emit(answer);
      }
    }
  };
  const receiver = Object.assign(new EventTarget(),wireless,{productId:0xfa09,productName:"Compx 2.4G Wireless Receiver"});
  const bluetooth = Object.assign(new EventTarget(),wireless,{productId:0xfa07,productName:"RK R75 Bluetooth"});
  const diagnostic = {...USB,productId:0x9999,productName:"Other RK",open() { throw Error("diagnostic device must never open"); }};
  const descriptorOnly = {...receiver,collections:[{...rfCollection,outputReports:[report(18,19)]}],open() { throw Error("wrong receiver interface"); }};
  const wrongBluetooth = {...descriptorOnly,productId:0xfa07,productName:"RK R75 Bluetooth"};
  const hid = new EventTarget();
  hid.getDevices = async () => [];
  hid.requestDevice = async ({filters}) => {
    requests.push(filters);
    return models.filter(device => filters.some(filter => device.vendorId === filter.vendorId &&
      (!filter.productId || filter.productId === device.productId) && (!filter.usagePage ||
        device.collections.some(c=>c.usagePage === filter.usagePage && c.usage === filter.usage))));
  };
  Object.defineProperty(navigator,"hid",{value:hid});
  const batteryCalls = [];
  let cancelBatteryPicker = false, batteryGranted = false, batteryPickerGate, batteryReadGate;
  const batteryCharacteristic = {
    async readValue() {
      check(batteryGatt.connected,"GATT connected during battery read");
      batteryCalls.push("readValue");
      await batteryReadGate;
      return new DataView(Uint8Array.of(100).buffer);
    }
  };
  const batteryService = {
    async getCharacteristic(id) {
      equal(id,"battery_level","standard battery characteristic");
      batteryCalls.push("getCharacteristic");
      return batteryCharacteristic;
    }
  };
  const batteryGatt = {
    connected:false,
    async connect() {
      check(!this.connected,"GATT connects once per battery read");
      batteryCalls.push("connect");
      this.connected = true;
      return this;
    },
    async getPrimaryService(id) {
      equal(id,"battery_service","standard battery service");
      batteryCalls.push("getPrimaryService");
      return batteryService;
    },
    disconnect() {
      check(this.connected,"GATT was connected before disconnect");
      batteryCalls.push("disconnect");
      this.connected = false;
    }
  };
  const batteryDevice = {id:"r75-ble",name:"RK-R75",gatt:batteryGatt};
  const unrelatedDevice = {id:"headphones",name:"Headphones",gatt:{connect() {
    batteryCalls.push("connectHeadphones");
    throw new Error("unrelated device must never open");
  }}};
  const webBluetooth = {
    async getDevices() {
      batteryCalls.push("getDevices");
      return batteryGranted ? [unrelatedDevice,batteryDevice] : [unrelatedDevice];
    },
    async requestDevice(options) {
      equal(options,{filters:[{services:["battery_service"]}],optionalServices:["battery_service"]},"battery picker filters");
      batteryCalls.push("requestDevice");
      await batteryPickerGate;
      if (cancelBatteryPicker) throw new DOMException("No device selected","NotFoundError");
      batteryGranted = true;
      return batteryDevice;
    }
  };
  Object.defineProperty(navigator,"bluetooth",{value:undefined,writable:true});
  const userActivation = {isActive:false};
  Object.defineProperty(navigator,"userActivation",{value:userActivation});
  for (const name of ["rk-r75.slots.v1","rk-r75.recovery.v1","rk-r75.battery-device.v1"]) localStorage.removeItem(name);
  localStorage.setItem("rk-r75.draft.v1",JSON.stringify({name:"旧版草稿",events:[]}));

  function visible(id) {
    const node = $(id);
    return !!node.getClientRects().length && !node.parentElement.closest("details:not([open])");
  }
  function checkModes(active) {
    equal([...document.querySelectorAll('[name="deviceMode"]:checked')].map(input=>input.value),[active],"one mode selected");
    equal(["usbConnection","radioConnection","bluetoothConnection"].filter(visible),[active+"Connection"],"one transport shown");
    equal(visible("bluetoothBattery"),active === "bluetooth","battery label is Bluetooth-only");
    if (active !== "bluetooth") check(!visible("refreshBluetoothBattery"),"battery fallback is Bluetooth-only");
    for (const id of ["deviceActions","keyboardSettings","deviceAdvanced"]) check(visible(id),id + " shared across modes");
  }
  function tab(name) { document.querySelector(`[data-tab="${name}"]`).click(); }
  function slot(index) { document.querySelector(`[data-slot="${index}"]`).click(); }
  function effectButton(mode) { return $("effectGrid").querySelector(`[data-effect="${mode}"]`); }
  function colorPreset(color) { return $("paintSwatches").querySelector(`[data-color="${color}"]`); }
  function checkKnob(boardId) {
    const board = $(boardId);
    const knob = board.querySelector("button.knob");
    for (const width of [545,760,1100]) {
      board.style.width = width + "px";
      const size = knob.getBoundingClientRect(), cell = knob.parentElement.getBoundingClientRect();
      check(size.width > 0 && Math.abs(size.width-size.height) < 0.1,"round knob in " + boardId + " at " + width + "px");
      check(Math.abs(size.left+size.width/2-cell.left-cell.width/2) < 0.6 && Math.abs(size.top+size.height/2-cell.top-cell.height/2) < 0.6,"knob centered in its grid slot");
    }
    board.style.removeProperty("width");
  }
  function change(id,value,event="change") {
    const field = $(id);
    if (typeof value === "boolean") field.checked = value;
    else field.value = value;
    field.dispatchEvent(new Event(event,{bubbles:true}));
  }
  async function until(test,text) {
    for (let i=0; i<600; i++) {
      if (test()) return;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    throw Error("Timed out: " + text);
  }
  async function clickAndWait(id) {
    check(!$(id).disabled,id + " disabled");
    $(id).click();
    await until(()=>!busy,id);
  }
  const waitForBattery = () => until(()=>!bluetoothBatteryJob,"one-shot battery read");
  async function chooseMode(mode) {
    document.querySelector(`[name="deviceMode"][value="${mode}"]`).click();
    await until(()=>!busy,"mode change");
    checkModes(mode);
  }
  function key(code,type,target) {
    const event = new KeyboardEvent(type,{code,bubbles:true,cancelable:true});
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }
  async function restore(file) {
    tab("device");
    $("deviceAdvanced").open = true;
    const transfer = new DataTransfer();
    transfer.items.add(new File([JSON.stringify(file)],"recovery.json"));
    $("configFile").files = transfer.files;
    const previous = importedConfig;
    $("configFile").dispatchEvent(new Event("change"));
    await until(()=>importedConfig !== previous,"import backup");
    await clickAndWait("restoreConfig");
  }

  async function runTests() {
    await until(()=>!busy,"startup");
    const nav = document.querySelector(".nav");
    equal(nav.nextElementSibling.id,"keyPanel","no status row between navigation and tab panels");
    check(!$("message") && !$("errorToast").textContent,"no normal global status area or toast");
    equal(document.title,"Keyboard Studio · 键盘驱动","model-neutral browser title");
    check(document.querySelector(".brand").textContent.includes("KEYBOARD STUDIO"),"model-neutral brand");
    equal($("workbenchTitle").textContent,"键盘驱动","disconnected heading is model neutral");
    checkKnob("board");
    const page = document.querySelector("main").textContent;
    for (const text of ["本地键盘工作台","最高亮度：","应用前会备份灯光","读取后显示板载键值","本地保存宏草稿"]) {
      check(!page.includes(text),"removed copy: " + text);
    }
    check(!document.querySelector("footer, dialog, #brightnessHint"),"removed footer, dialog and brightness hint");
    equal([$("brightness").max,$("brightnessValue").textContent],["4","4 / 4"],"decimal brightness up to four");
    tab("device");
    checkModes("usb");
    check(!$("deviceAdvanced").open && !visible("diagnose"),"advanced diagnostics collapsed by default");
    await chooseMode("bluetooth");
    await waitForBattery();
    check(!visible("refreshBluetoothBattery") && !$("errorToast").textContent,"missing Web Bluetooth is silent");
    navigator.bluetooth = webBluetooth;
    await chooseMode("radio");
    await chooseMode("bluetooth");
    await waitForBattery();
    equal(batteryCalls.splice(0),["getDevices"],"selecting Bluetooth checks authorization without prompting");
    models = [USB,receiver,bluetooth];
    await clickAndWait("connectBluetooth");
    await waitForBattery();
    equal(batteryCalls.splice(0),["getDevices"],"expired activation leaves the automatic battery read silent");
    check(link.ready && visible("refreshBluetoothBattery"),"WebHID still connects when Chrome cannot show the BLE chooser");
    await clickAndWait("disconnectBluetooth");

    userActivation.isActive = true;
    cancelBatteryPicker = true;
    let dismissBatteryPicker;
    batteryPickerGate = new Promise(resolve=>{ dismissBatteryPicker = resolve; });
    await clickAndWait("connectBluetooth");
    await until(()=>batteryCalls.at(-1) === "requestDevice","battery chooser while WebHID is ready");
    equal(batteryCalls.splice(0),["getDevices","requestDevice"],"connecting Bluetooth offers one battery authorization");
    check(link.ready && bluetooth.opened,"waiting on BLE permission does not block WebHID readiness");
    dismissBatteryPicker();
    await waitForBattery();
    check(link.ready && bluetooth.opened && !$("errorToast").textContent,"canceled BLE permission leaves WebHID connected silently");
    check(visible("refreshBluetoothBattery"),"canceled permission leaves a small battery fallback");
    await clickAndWait("disconnectBluetooth");
    cancelBatteryPicker = false;
    await clickAndWait("connectBluetooth");
    await waitForBattery();
    equal($("bluetoothBattery").textContent,"电量 100%","Bluetooth connection shows its battery automatically");
    const batteryReadCalls = ["connect","getPrimaryService","getCharacteristic","readValue","disconnect"];
    equal(batteryCalls.splice(0),["getDevices","requestDevice",...batteryReadCalls],"permission grants exactly one GATT read followed by disconnect");
    check(!batteryGatt.connected && link.ready && bluetooth.opened && !visible("refreshBluetoothBattery"),"the battery is reported alongside the existing Bluetooth WebHID connection");
    await chooseMode("radio");
    check(!$("bluetoothBattery").textContent,"leaving Bluetooth clears the battery reading");
    userActivation.isActive = false;
    localStorage.removeItem("rk-r75.battery-device.v1");
    await chooseMode("bluetooth");
    await waitForBattery();
    equal(batteryCalls.splice(0),["getDevices",...batteryReadCalls],"previous permission triggers a silent read without user activation");
    check(!batteryGatt.connected && !link && $("bluetoothBattery").textContent === "电量 100%","authorized read works in Bluetooth mode without WebHID");
    radio.length = 0;
    models = [USB,receiver,wrongBluetooth];
    await clickAndWait("connectBluetooth");
    equal(requests.at(-1),[{vendorId:0x3554,productId:0xfa07,usagePage:0xff02,usage:2}],"Bluetooth-only filter");
    check(link.device === wrongBluetooth && !link.ready && $("armWrite").disabled && radio.length === 0,
      "wrong Bluetooth descriptor is diagnostic only");
    await chooseMode("radio");
    models = [descriptorOnly];
    await clickAndWait("findReceiver");
    check(link.device === descriptorOnly && !link.ready && radio.length === 0,"wrong receiver descriptor is diagnostic only");
    equal(requests.at(-1).map(f=>[f.vendorId,f.productId,f.usagePage]),[[0x3554,0xfa09,0xff02],[0x3554,0xfa09,0xff04]],"radio-only filters");
    await chooseMode("usb");
    check(!link,"switch detaches previous transport");
    models = [diagnostic];
    await clickAndWait("findVendor");
    check(link.device === diagnostic && !link.ready && wired.length === 0,"vendor fallback remains diagnostic only");
    equal($("workbenchTitle").textContent,diagnostic.productName,"diagnostic heading displays the actual device name");
    equal(requests.at(-1),[{vendorId:0x258a},{vendorId:0x3554}],"vendor search filters");
    await clickAndWait("disconnectUsb");
    equal($("workbenchTitle").textContent,"键盘驱动","disconnect restores the generic heading");
    passed.push("exclusive connection panels, radio/USB/vendor filters and diagnostic-only fallback");

    tab("macros");
    equal([...$("slots").querySelectorAll("strong")].map(node=>node.textContent),Array.from({length:10},(_,i)=>"Slot "+(i+1)),"ten visible slots");
    equal($("macroName").value,"旧版草稿","legacy draft migration");
    slot(5);
    change("macroName","Text draft","input");
    await clickAndWait("captureKey");
    check(key("Slash","keydown",$("captureKey")) && key("Slash","keyup",$("captureKey")),"key capture cancels propagation and default");
    equal($("eventKey").value,"slash","captured slash");
    await clickAndWait("addEvent");
    equal(draft.events.map(e=>[e.type,e.key]),[["down","slash"],["up","slash"]],"default paired action");
    change("eventType","up");
    await clickAndWait("addEvent");
    equal(draft.events.at(-1).type,"up","explicit release action");
    change("textPhrase","A! b");
    await clickAndWait("insertText");
    equal(draft.events.slice(3).map(e=>e.key),["leftshift","a","a","leftshift","leftshift","1","1","leftshift","space","space","b","b"],"insert text pairs with needed Shift actions");
    const actions = draft.events.length;
    change("textPhrase","中文");
    await clickAndWait("insertText");
    equal(draft.events.length,actions,"unsupported text does not partially append");
    check($("errorToast").textContent.includes("无法插入"),"invalid text shows an error toast");
    tab("keys");
    tab("macros");
    slot(6);
    equal([$("macroName").value,draft.events.length],["",0],"empty slot has its own editor");
    slot(5);
    equal([$("macroName").value,draft.events.length],["Text draft",actions],"dirty draft survives slot switching");
    slot(6);
    $("fixedTiming").click();
    equal($("fixedDelay").value,"10","default fixed interval");
    change("fixedDelay","17");
    await clickAndWait("startRecord");
    let leaked = false;
    const leak = () => { leaked = true; };
    $("stopRecord").addEventListener("keydown",leak);
    for (const code of ["Enter","Space","Tab","ArrowDown","Unidentified"]) {
      check(key(code,"keydown",$("stopRecord")) && key(code,"keyup",$("stopRecord")),"recording consumes " + code);
    }
    $("stopRecord").removeEventListener("keydown",leak);
    check(recording && !leaked,"recording did not activate the stop button or reach it");
    await clickAndWait("stopRecord");
    equal(draft.events.map(e=>[e.key,e.delay]),["enter","space","tab","down"].flatMap(name=>[[name,17],[name,17]]),"fixed recording delay");
    slot(7);
    document.querySelector('[name="recordTiming"][value="real"]').click();
    await clickAndWait("startRecord");
    key("KeyA","keydown",$("stopRecord"));
    await new Promise(resolve=>setTimeout(resolve,25));
    key("KeyA","keyup",$("stopRecord"));
    await clickAndWait("stopRecord");
    check(draft.events[0].delay >= 15 && draft.events[1].delay === 0,"real delay follows captured timing");
    equal($("errorToast").textContent,"","stopping a recording shows no toast");
    for (const name of ["lights","keys","device"]) {
      tab("macros");
      tab(name);
      equal($("errorToast").textContent,"","no macro notification when switching to " + name);
    }
    tab("macros");
    $("startRecord").click();
    tab("lights");
    check(!recording && !$("errorToast").textContent,"leaving an active recording doesn't announce it on the next tab");
    passed.push("ten-slot switching, legacy and per-slot drafts, paired/single key events, physical capture, text and recording interception");

    memory.colors.set([0x23,0x45,0x67],27);
    memory.colors.fill(0x55,420);
    const legacy = encodeRecord({name:"Slot 13",events:[{type:"down",key:"q",delay:0}]});
    memory.bank.set(packBank([...Array(12).fill(EMPTY_RECORD),legacy]));
    models = [USB,receiver];
    tab("device");
    await clickAndWait("connectUsb");
    checkModes("usb");
    check(link.device === USB && !visible("findReceiver"),"USB connection hides receiver and wake action");
    equal($("workbenchTitle").textContent,"RK R75","verified USB connection displays the keyboard model");
    check(requests.at(-1).every(f=>f.vendorId === 0x258a),"USB-only chooser");
    check(!$("armWrite").checked && $("applyKey").disabled,"connected read-only");
    equal([$("debounceMode").value,$("sleepMinutes").value,$("sleepValue").textContent],["office","10","10 分钟"],"decode USB keyboard settings from identify without another read");
    check($("saveKeyboardSettings").disabled,"keyboard settings honor the write switch");
    $("armWrite").click();
    const usbSettings = memory.cfg.slice();
    change("debounceMode","game");
    change("sleepMinutes","30","input");
    wired.length = 0;
    await clickAndWait("saveKeyboardSettings");
    equal(wired.map(x=>x.cmd),[0x82,0x84,0x04,0x84],"USB keyboard settings use only a read-modify-write and verification of 0x84");
    equal([...memory.cfg].flatMap((value,index)=>value === usbSettings[index] ? [] : [[index,value]]),[[0x03,0x01],[0x18,0x3c]],"official game byte and whole-minute sleep encoding preserve every other byte");
    check(lastBackup.cfg.length === 128 && !lastBackup.keys && !lastBackup.macros && !lastBackup.colors && !lastBackup.perKey,"settings backup contains only previous config block");
    const settingsBackup = lastBackup;
    await restore(settingsBackup);
    equal([$("debounceMode").value,$("sleepMinutes").value],["office","10"],"scoped settings restore also refreshes device screen");
    tab("macros");
    await until(()=>!busy,"automatic macro read");
    $("readMacros").click();
    tab("lights");
    await until(()=>!busy,"read macros in background");
    equal($("errorToast").textContent,"","late macro read result does not leak onto lighting page");
    tab("macros");
    slot(5);
    change("triggerMode","fn");
    change("triggerKey","slash");
    wired.length = 0;
    await clickAndWait("writeMacro");
    equal(uint32(memory.keys[1],matrix.indexOf("slash")),0x03010105,"USB save binds Fn plus slash");
    check($("slots").querySelector('[data-slot="5"]').textContent.includes("Fn + /"),"row shows real board binding");
    const usbWriteOrder = wired.filter(x=>x.cmd<0x80).map(x=>x.cmd);
    equal(usbWriteOrder,[0x05,0x03],"macro is written before its binding");
    check(wired.filter(x=>x.cmd===0x83).every(x=>x.layer===1),"Fn binding only reads and verifies the Fn layer");
    check(lastBackup.macros.length === 512 && lastBackup.keys[1] && !lastBackup.cfg,"compound transaction backup; one macro page, one key layer, no light");
    check(bytesEqual(unpackBank(memory.bank)[12].raw,legacy),"USB hidden legacy slot retained");
    slot(4);
    slot(5);
    equal([$("macroName").value,$("triggerMode").value,$("triggerKey").value],["Text draft","fn","slash"],"real binding populates editor");
    change("triggerMode","none");
    await clickAndWait("writeMacro");
    equal(uint32(memory.keys[1],matrix.indexOf("slash")),defaultKeyAt(1,"slash"),"no binding restores previous key's default");
    change("macroName","No mapping","input");
    wired.length = 0;
    await clickAndWait("writeMacro");
    check(!wired.some(x=>[0x83,0x03].includes(x.cmd)),"unbound macro edit skips unrelated key layers");

    tab("keys");
    keyButtons.get("f1").click();
    change("target",String(codeForKey("b")));
    wired.length = 0;
    await clickAndWait("applyKey");
    equal(wired.map(x=>x.cmd),[0x82,0x83,0x03,0x83],"USB remap reads and verifies only target layer");
    equal(uint32(memory.keys[0],matrix.indexOf("f1")),codeForKey("b"),"USB remap readback");
    const keyRecovery = lastBackup;
    await restore(keyRecovery);
    equal(uint32(memory.keys[0],matrix.indexOf("f1")),0,"scoped recovery restores USB key");
    tab("lights");
    await clickAndWait("readLights");
    equal($("color").value,"#452367","fixed color decode");
    equal([...$("effectGrid").querySelectorAll("[data-effect]")].map(button=>button.textContent),
      ["常亮","呼吸","彩虹","光影飞逝","雨滴","彩虹轮","涟漪","繁星点点","踏雪无痕","贪吃蛇","霓虹流光","按键反应","正弦波","绽放","逐键自定义","关闭"],"all verified effects in the button grid");
    check(effectButton(1).getAttribute("aria-pressed") === "true" && !visible("speedRow"),"read selects steady and hides speed");
    effectButton(2).click();
    check(effectButton(2).getAttribute("aria-pressed") === "true" && effectButton(1).getAttribute("aria-pressed") === "false" && visible("speedRow"),"dynamic effect selection shows speed");
    effectButton(3).click();
    check(!visible("colorRow"),"automatic rainbow effect has no fixed color controls");
    effectButton(0).click();
    check($("brightness").disabled && !visible("speedRow"),"lights off hides speed and disables brightness");
    await clickAndWait("discardLights");
    check(effectButton(1).getAttribute("aria-pressed") === "true" && $("applyLights").disabled,"discard restores read-back effect and clears dirty state");
    const usbColorBackup = {...await collectConfig(link),kind:"lighting"};
    wired.length = 0;
    await clickAndWait("whiteLight");
    equal($("color").value,"#ffffff","white shortcut selects white swatch");
    check($("whiteLight").getAttribute("aria-pressed") === "true" && $("lightStatus").dataset.dirty === "true","white shortcut is selected and marks unsaved");
    check(wired.length === 0 && memory.colors[27] === 0x23,"color edits stay on the page until save");
    await clickAndWait("applyLights");
    equal([...memory.colors.slice(27,30)],[255,255,255],"white shortcut writes the active palette entry");
    wired.length = 0;
    await clickAndWait("rainbow");
    check($("rainbow").getAttribute("aria-pressed") === "true" && $("whiteLight").getAttribute("aria-pressed") === "false","cycle shortcut replaces white selection");
    await clickAndWait("applyLights");
    equal(memory.cfg[8],7,"rainbow shortcut sets the existing cycle slot");
    equal(wired.map(x=>x.cmd),[0x82,0x84,0x04,0x84],"rainbow shortcut does not rewrite the palette");
    await restore(usbColorBackup);
    tab("lights");
    wired.length = 0;
    change("brightness","2","input");
    await clickAndWait("applyLights");
    equal(wired.map(x=>x.cmd),[0x82,0x84,0x04,0x84],"USB brightness touches cfg only");
    equal(memory.cfg[6],2,"USB brightness data");
    const oldLighting = {...await collectConfig(link),kind:"lighting"};
    oldLighting.cfg[6] = 4;
    await restore(oldLighting);
    equal(memory.cfg[6],4,"legacy lighting backup restored");
    tab("lights");
    flags.dropWrite = true;
    change("brightness","3","input");
    const lightTop = $("lightPanel").getBoundingClientRect().top;
    await clickAndWait("applyLights");
    check(!$("armWrite").checked && $("errorToast").textContent.includes("读回数据不一致"),"USB readback mismatch disarms writes and shows an error toast");
    equal(getComputedStyle($("errorToast")).position,"fixed","error uses a non-layout toast");
    equal($("lightPanel").getBoundingClientRect().top,lightTop,"error toast doesn't shift the light panel");
    await until(()=>!$("errorToast").textContent,"automatic error toast dismissal");
    flags.dropWrite = false;
    tab("device");
    $("armWrite").click();
    tab("lights");
    await clickAndWait("discardLights");
    const usbKey = matrix.indexOf("esc");
    const usbGap = matrix.indexOf("-");
    memory.perKey[usbGap] = 37;
    $("customLights").click();
    colorPreset("#0000ff").click();
    await clickAndWait("paintAll");
    wired.length = 0;
    await clickAndWait("applyLights");
    equal(wired.map(x=>x.cmd),[0x82,0x84,0x86,0x04,0x84,0x06,0x86],"USB custom mode writes profile then per-key block and verifies just those blocks");
    equal([memory.cfg[10],memory.perKey[usbKey],memory.perKey[usbKey+126],memory.perKey[usbKey+252],memory.perKey[usbGap]],
      [18,0,0,255,37],"USB paint all sends GRB and preserves an unmapped LED");
    await restore(usbColorBackup);
    passed.push("verified/single-switch USB writes, macro save/bind/unbind, remap, brightness, scoped backup/restore and mismatch detection");

    tab("device");
    await chooseMode("radio");
    flags.online = false;
    memory.cfg[0x03] = 0;
    await clickAndWait("findReceiver");
    check(link.device === receiver && !link.ready && !$("findReceiver").disabled,"sleeping receiver can reconnect in place");
    const pickerCount = requests.length;
    flags.online = true;
    await clickAndWait("findReceiver");
    equal(requests.length,pickerCount,"wake retry does not reopen chooser");
    checkModes("radio");
    check(link.ready && !$('armWrite').disabled && !visible("connectUsb"),"verified radio readiness, USB panel hidden");
    equal($("workbenchTitle").textContent,"RK R75","verified radio displays the paired keyboard model instead of the receiver name");
    $("armWrite").click();
    equal([$("debounceMode").value,$("sleepMinutes").value],["game","10"],"Let Me Drive game code 0 is recognized over 2.4G");
    const radioSettings = memory.cfg.slice();
    change("sleepMinutes","0","input");
    radio.length = 0;
    await clickAndWait("saveKeyboardSettings");
    equal(radio.filter(x=>x.cmd>=0x40 || (x.cmd===4 && x.part===0)).map(x=>x.cmd),[0x44,0x04,0x44],"radio settings only touch the partitioned cfg block");
    equal([...memory.cfg].flatMap((value,index)=>value === radioSettings[index] ? [] : [[index,value]]),[[0x18,0]],"radio zero disables sleep and leaves legacy game code intact");
    equal($("sleepValue").textContent,"不休眠","zero minutes label");
    change("debounceMode","office");
    await clickAndWait("saveKeyboardSettings");
    equal(memory.cfg[0x03],3,"official office byte stored over wireless");
    tab("macros");
    await until(()=>!busy,"radio slots");
    slot(1);
    change("macroName","Radio macro","input");
    change("eventType","tap");
    await clickAndWait("addEvent");
    change("triggerMode","single");
    change("triggerKey","f2");
    radio.length = 0;
    await clickAndWait("writeMacro");
    equal(unpackBank(memory.bank)[1].name,"Radio macro","radio macro stored");
    equal(uint32(memory.keys[0],matrix.indexOf("f2")),0x03010101,"radio single-key binding");
    equal(radio.filter(x=>x.cmd===0x43).map(x=>x.address),[0,0],"radio macro save only reads and verifies touched page");
    equal(radio.filter(x=>x.cmd===0x41).map(x=>x.address),[0,0],"radio macro bind limits reads to the default layer");
    check(!radio.some(x=>[0x42,0x44,0x49].includes(x.cmd)),"macro transaction ignores lighting");
    check(bytesEqual(unpackBank(memory.bank)[12].raw,legacy),"radio hidden legacy slot retained");
    const radioMacroBackup = lastBackup;
    await clickAndWait("deleteMacro");
    equal(uint32(memory.keys[0],matrix.indexOf("f2")),codeForKey("f2"),"clear unbinds and restores default");
    check(!unpackBank(memory.bank)[1].name,"clear empties slot");
    await restore(radioMacroBackup);
    check(!unpackBank(memory.bank)[1].name && uint32(memory.keys[0],matrix.indexOf("f2")) === 0,"compound backup restores pre-save macro and key");

    const late = encodeRecord({name:"Late page",events:Array(15).fill({type:"down",key:"b",delay:1})});
    const filler = encodeRecord({name:"Four pages",events:Array(510).fill({type:"down",key:"a",delay:1})});
    memory.bank.fill(0x77);
    memory.bank.set(packBank([filler,late]));
    tab("macros");
    await clickAndWait("readMacros");
    slot(1);
    change("macroName","Next page","input");
    radio.length = 0;
    await clickAndWait("writeMacro");
    equal(radio.filter(x=>x.cmd===0x43).map(x=>x.address),[0,16,32,48,64,64],"large bank reads used pages and verifies only changed page");
    check(memory.bank.slice(3584).every(x=>x===0x77),"unused macro tail stays intact");
    tab("device");
    radio.length = 0;
    await clickAndWait("diagnose");
    equal(radio.filter(x=>x.cmd===0x43).map(x=>x.address),[0,16,32,48,64,80,96,112],"advanced diagnostic reads all eight macro pages");

    tab("lights");
    flags.badReads = 1;
    radio.length = 0;
    await clickAndWait("readLights");
    equal(radio.filter(x=>x.cmd === 0x42).length,2,"wireless checksum error retries once then succeeds");
    change("color","#123456","input");
    radio.length = 0;
    await clickAndWait("applyLights");
    equal([...memory.colors.slice(27,30)],[0x34,0x12,0x56],"radio palette GRB write");
    check(memory.colors.slice(420).every(x=>x===0x55),"radio palette trailer retained");
    equal(radio.filter(x=>x.cmd===0x49).length,2,"radio palette read and one full verification");
    const i = matrix.indexOf("q"), j = matrix.indexOf("w"), hole = matrix.indexOf("-");
    memory.perKey[hole] = 0x77;
    effectButton(18).click();
    check($("customLights").checked && visible("perKey") && !visible("speedRow"),"custom grid button opens the linked painter");
    checkKnob("paintBoard");
    equal($("paintSwatches").children.length,8,"eight paint presets");
    equal($("paintBoard").querySelectorAll("button.key").length,keyButtons.size,"paint board matches the physical layout");
    $("customLights").click();
    check(effectButton(1).getAttribute("aria-pressed") === "true" && !visible("perKey"),"custom toggle restores the previous effect");
    $("customLights").click();
    check(effectButton(18).getAttribute("aria-pressed") === "true","custom toggle selects the grid button");
    radio.length = 0;
    colorPreset("#ff0000").click();
    check(colorPreset("#ff0000").getAttribute("aria-pressed") === "true","paint preset has an accessible selected state");
    paintKeys.get("q").click();
    change("paintColor","#ad3527","input");
    paintKeys.get("w").click();
    equal($("paintCount").textContent,"已涂 2 个键","two brush strokes update preview and count");
    check(paintKeys.get("q").hasAttribute("data-painted") && $("lightStatus").dataset.dirty === "true","painted key and dirty status");
    check(radio.length === 0 && memory.perKey[i+126] === 0,"painting does not send HID reports before save");
    await clickAndWait("readLights");
    equal($("paintCount").textContent,"已涂 2 个键","reading fresh device data keeps staged paint strokes");
    radio.length = 0;
    await clickAndWait("applyLights");
    equal([memory.cfg[10],memory.perKey[i],memory.perKey[i+126],memory.perKey[i+252]],[18,0,255,0],"radio preset color uses existing GRB planes");
    equal([memory.perKey[j],memory.perKey[j+126],memory.perKey[j+252]],[0x35,0xad,0x27],"radio custom brush uses existing GRB planes");
    equal(memory.perKey[hole],0x77,"writes preserve unmapped LED bytes");
    equal(radio.filter(x=>x.cmd===0x42).length,2,"painter reads and verifies the 378-byte block once per save");
    check(!lastBackup.colors && lastBackup.perKey.length === 378 && $("applyLights").disabled,"paint backup is scoped; save clears dirty state");
    colorPreset("#0000ff").click();
    await clickAndWait("paintAll");
    equal($("paintCount").textContent,"已涂 " + paintKeys.size + " 个键","paint all counts only physical keys");
    await clickAndWait("clearPaint");
    equal($("paintCount").textContent,"已涂 0 个键","clear all preview");
    await clickAndWait("discardLights");
    equal($("paintCount").textContent,"已涂 2 个键","discard restores last saved colors, including imported board data");
    await clickAndWait("clearPaint");
    await clickAndWait("applyLights");
    equal([memory.perKey[i+126],memory.perKey[j+126],memory.perKey[hole]],[0,0,0x77],"save clear clears physical keys only");
    const fullBackup = await collectConfig(link);
    check(fullBackup.macros.length === 4096 && fullBackup.colors.length === 420,"manual full backup legacy format");
    fullBackup.cfg[6] = 4;
    await restore(fullBackup);
    equal(memory.cfg[6],4,"legacy full backup restored");
    tab("lights");
    flags.badAck = true;
    effectButton(0).click();
    await clickAndWait("applyLights");
    check(!$("armWrite").checked && $("errorToast").textContent.includes("确认不符"),"bad ACK disarms radio writes");
    flags.badAck = false;
    tab("device");
    equal($("errorToast").textContent,"","switching tabs dismisses an existing error toast");
    $("armWrite").click();
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function(name,value) {
      if (name === "rk-r75.recovery.v1") throw new Error("localStorage full");
      return save.call(this,name,value);
    };
    tab("lights");
    radio.length = 0;
    try { await clickAndWait("applyLights"); } finally { Storage.prototype.setItem = save; }
    check(!radio.some(x=>[1,2,3,4,9].includes(x.cmd)) && !$("armWrite").checked,"failed backup blocks radio writes");
    tab("device");
    await clickAndWait("disconnectRadio");
    flags.wrongModel = true;
    radio.length = 0;
    await clickAndWait("findReceiver");
    equal(radio.map(x=>x.cmd),[7,5],"unknown wireless identity blocks configuration traffic");
    check(!link.ready && $("armWrite").disabled,"unknown radio stays read-only");
    await chooseMode("bluetooth");
    check(!link && !receiver.opened && !$("armWrite").checked,"Bluetooth switch leaves no open session");
    hid.dispatchEvent(Object.assign(new Event("connect"),{device:receiver}));
    check(!busy && !link && !receiver.opened,"2.4G reconnect event cannot take over the Bluetooth mode");
    models = [USB,receiver,bluetooth];
    radio.length = 0;
    flags.online = false;
    tab("keys");
    await clickAndWait("connect");
    equal(requests.at(-1),[{vendorId:0x3554,productId:0xfa07,usagePage:0xff02,usage:2}],"quick Bluetooth filter");
    equal(radio.map(x=>x.cmd),[5],"unknown Bluetooth identity sends no configuration commands or receiver status check");
    check(link.device === bluetooth && !link.ready && $("armWrite").disabled,"unknown Bluetooth firmware cannot write");
    flags.wrongModel = false;
    const bluetoothPickerCount = requests.length;
    await clickAndWait("connectBluetooth");
    equal(requests.length,bluetoothPickerCount,"Bluetooth wake retry does not reopen chooser");
    checkModes("bluetooth");
    check(link.ready && bluetooth.opened && !USB.opened && !receiver.opened,"only verified Bluetooth is open");
    equal($("deviceLabel").textContent,"蓝牙 · 已连接","Bluetooth connection label");
    check(!$("armWrite").checked && !$("armWrite").disabled,"Bluetooth uses the initially disarmed shared write switch");
    $("deviceAdvanced").open = true;
    await clickAndWait("diagnose");
    equal(radio.filter(x=>x.cmd===0x43).map(x=>x.address),[0,16,32,48,64,80,96,112],"Bluetooth reads all eight macro pages");
    tab("lights");
    await clickAndWait("readLights");
    check([0x42,0x44,0x49].every(cmd=>radio.some(x=>x.cmd === cmd)),"Bluetooth reads lighting blocks");
    check(!radio.some(x=>x.cmd === 7 || [1,2,3,4,9].includes(x.cmd)),"Bluetooth read path sends no status or write commands");
    tab("device");
    const bluetoothBefore = [...memory.cfg];
    change("sleepMinutes","12","input");
    check($("saveKeyboardSettings").disabled,"Bluetooth saves are gated by the shared switch");
    $("armWrite").click();
    radio.length = 0;
    await clickAndWait("saveKeyboardSettings");
    equal(memory.cfg[0x18],24,"Bluetooth configuration is persisted by the mock");
    equal(lastBackup.cfg,bluetoothBefore,"Bluetooth persists the old configuration block as backup");
    check(!lastBackup.keys && !lastBackup.macros && !lastBackup.colors && !lastBackup.perKey,"Bluetooth backup stays scoped");
    equal(radio.filter(x=>x.cmd>=0x40 || (x.cmd===4 && x.part===0)).map(x=>x.cmd),[0x44,4,0x44],"Bluetooth uses segmented ACK and readback");
    change("sleepMinutes","13","input");
    flags.badAck = true;
    await clickAndWait("saveKeyboardSettings");
    flags.badAck = false;
    check(!$("armWrite").checked && $("errorToast").textContent.includes("确认不符"),"Bluetooth bad ACK disarms the shared switch");
    $("armWrite").click();
    flags.dropWrite = true;
    await clickAndWait("saveKeyboardSettings");
    flags.dropWrite = false;
    check(!$("armWrite").checked && $("errorToast").textContent.includes("读回数据不一致"),"Bluetooth write still requires matching readback after ACK");
    await waitForBattery();
    equal($("bluetoothBattery").textContent,"电量 100%","battery level alongside the Bluetooth WebHID session");
    check(link.ready && bluetooth.opened,"battery read preserves the Bluetooth WebHID connection");
    $("armWrite").click();
    await chooseMode("usb");
    check(!link && !bluetooth.opened && !$("armWrite").checked,"switching away closes Bluetooth and disarms writes");
    check(!$("bluetoothBattery").textContent,"switching a connected Bluetooth keyboard to USB clears its battery reading");
    await chooseMode("bluetooth");
    await clickAndWait("connectBluetooth");
    await waitForBattery();
    await clickAndWait("disconnectBluetooth");
    check(!$("bluetoothBattery").textContent && !link && !bluetooth.opened,"Bluetooth disconnect clears the battery reading");

    await clickAndWait("connectBluetooth");
    await waitForBattery();
    let releaseBatteryRead;
    batteryReadGate = new Promise(resolve=>{ releaseBatteryRead = resolve; });
    await clickAndWait("connectBluetooth");
    await until(()=>batteryCalls.at(-1) === "readValue","pending GATT battery read");
    await bluetooth.close();
    hid.dispatchEvent(Object.assign(new Event("disconnect"),{device:bluetooth}));
    check(!$("bluetoothBattery").textContent,"unexpected Bluetooth disconnect clears the battery reading");
    releaseBatteryRead();
    await waitForBattery();
    check(!batteryGatt.connected && !$("bluetoothBattery").textContent,"late GATT result cannot restore a cleared battery reading");
    flags.online = true;
    passed.push("automatic Bluetooth battery on mode entry and connection, non-blocking BLE authorization, GATT cleanup and clearing on mode changes or disconnects");
    passed.push("FA07 Bluetooth filters and identity, exclusive sessions, key/macro/lighting reads, scoped backup, ACK and verified writes");
    passed.push("radio wake, identity, packet checksum/ACK, scoped macro save/bind/clear, palette trailer and per-key lighting");
    passed.push("effect grid, speed visibility, white and rainbow shortcuts, linked per-key painter and save/discard");
    passed.push("large macro banks, advanced diagnostic reads, and full, legacy lighting and compound scoped restores");
    passed.push("precise USB/2.4G keyboard settings encoding, scoped backup and readback");
    passed.push("no normal status row, auto-dismissed error toasts and round centered knobs on both boards");
    passed.push("generic site branding and device-aware USB, radio and diagnostic headings");
    return {passed};
  }

  window.addEventListener("load",async () => {
    let result;
    try { result = await runTests(); }
    catch (error) { result = {error:error.message,stack:error.stack,status:$("errorToast")?.textContent}; }
    const output = document.createElement("pre");
    output.textContent = JSON.stringify(result,null,2);
    document.body.prepend(output);
    await fetch("/result",{method:"POST",body:output.textContent});
  });
}

const tested = html.replace("<script>",`<script>(${browserTests.toString()})();</script>\n<script>`);
const host = "127.0.0.1";
const port = Number(process.env.TEST_PORT || 18769);
const server = createServer((request,response) => {
  if (request.method === "GET" && request.url === "/") {
    response.writeHead(200,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store"}).end(tested);
  } else if (request.method === "POST" && request.url === "/result") {
    let body = "";
    request.setEncoding("utf8").on("data",text=>{ body += text; }).on("end",() => {
      console.log(body);
      process.exitCode = JSON.parse(body).error ? 1 : 0;
      response.end("Done");
      server.close();
    });
  } else response.writeHead(404).end();
});
server.listen(port,host,()=>console.log(`Syntax OK. Open http://${host}:${port}/ in a desktop Chromium browser.`));
setTimeout(() => {
  if (process.exitCode === undefined) { console.error("No test results received."); process.exitCode = 1; }
  server.close();
},120000).unref();
