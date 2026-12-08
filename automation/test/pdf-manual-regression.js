'use strict';

// Opt-in network regression. Only the extraction job is exercised; no model or GitHub token is needed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadOfficialSource } = require('../src/source-loader');
const { buildSourceBundle } = require('../src/evidence-contract');
const { prepareAgentInput } = require('../src/agent-artifact');
const { parseIssue } = require('../src/issue-parser');
const { MAX_SOURCE_TEXT } = require('../src/config');

function physicalPage(text, number) {
  const marker = `--- Page ${number} ---\n`;
  assert(text.includes(marker), `Missing physical page ${number}`);
  return text.split(marker)[1].split(/\n--- Page \d+ ---/)[0];
}

// Taken from the printed grid of table 62, including vertically merged cells.
function checkWeatherRegisters(text) {
  const table = physicalPage(text, 178);
  assert.match(table, /Table 62\s+Measurement values in metric units/);
  assert.match(table, /Quantity \(Unit\).*SF.*S\/U/);
  assert.match(table, /1\) Scaling factor/);
  assert.match(physicalPage(text, 175), /measurement values are multiplied with a scaling factor/i);
  assert.match(physicalPage(text, 179), /5\) Accumulated value between 2 consecutive requests/);
  const rows = table.split('\n1) Scaling factor')[0].split(/\n(?=\d+\s+0x)/).slice(1);
  assert.equal(rows.length, 20);
  const groups = [
    [32, ['Air temperature', '(°C)'], -500, 600, 32767, 10, 'S'],
    [36, ['Dew point', '(°C)'], -500, 600, 32767, 10, 'S'],
    [40, ['Wind chill', 'temperature (°C)'], -600, 700, 32767, 10, 'S'],
    [42, ['Heater temperature', '(°C)'], -500, 1500, 32767, 10, 'S'],
    [43, ['Wind speed', '(m/s)'], 0, 750, 32767, 10, 'S'],
    [48, ['Wind speed', '(m/s)', 'Raw'], 0, 750, 32767, 10, 'S'],
    [49, ['Precipitation', 'accumulation', '(absolute) (mm)'], 0, 65530, 65535, 100, 'U'],
    [50, ['Precipitation', 'accumulation', '(differential) (mm)'], 0, 10000, 65535, 100, 'U'],
    [51, ['Precipitation', 'intensity (mm/h)'], 0, 20000, 65535, 100, 'U']
  ];
  rows.forEach((row, index) => {
    const number = 32 + index;
    const line = row.replace(/\s+/g, ' ').trim();
    const address = (number - 1).toString(16).toUpperCase().padStart(4, '0');
    assert(line.startsWith(`${number} 0x${address} `), line);
    const group = groups.find(([first]) => number === first);
    if (group) {
      const [, names, ...rangeAndScale] = group;
      for (const name of names) assert(line.includes(name), line);
      assert(line.includes(rangeAndScale.join(' ')), line);
      if (number !== 48) assert(line.includes('Instant'), line);
    } else if ([41, 47].includes(number)) {
      assert(line.endsWith('Reserved'), line);
    } else {
      const first = number < 36 ? 32 : number < 40 ? 36 : 43;
      assert(line.endsWith(['Min.', 'Max.', 'Avg.'][number - first - 1]), line);
    }
  });
}

// EM320-TH user guide, physical page 27, Device Type (channel ff, type 0f, one byte).
const deviceTypeRow = /\bDevice Type ff 0f 1 (.+?)(?= Serial Number ff 16 8\b)/;
const expectedDeviceTypes = ['00: Class A', '01: Class B', '02: Class C', '03: Class C to B'];

function assertEM320DeviceTypes(table) {
  const row = table.match(deviceTypeRow);
  assert.ok(row, 'EM320-TH uplink table is missing its Device Type row (ff/0f, 1 byte)');
  const entries = row[1].split(/\s*,\s*/).map(entry => entry.replace(/\s*:\s*/, ': ')).sort();
  assert.deepEqual(entries, expectedDeviceTypes, 'EM320-TH Device Type code-to-class mapping');
}

function checkEM320DeviceTypeSwap(table) {
  assertEM320DeviceTypes(table);
  const swapped = table.replace(deviceTypeRow, row => row
    .replace(/(00\s*:\s*)Class A\b/, '$1Class C')
    .replace(/(02\s*:\s*)Class C\b/, '$1Class A'));
  assert.throws(() => assertEM320DeviceTypes(swapped), {
    code: 'ERR_ASSERTION',
    expected: expectedDeviceTypes,
    actual: ['00: Class C', '01: Class B', '02: Class A', '03: Class C to B']
  });
}

function checkSensorUplink(text) {
  const page = physicalPage(text, 27).replace(/\s+/g, ' ');
  assert.match(page, /little-endian/);
  const table = page.split('Item Channel Type Byte Description ')[1].split('Basic Information')[0];
  checkEM320DeviceTypeSwap(table);
  for (const field of [
    /Power On ff 0b 1/, /Protocol Version ff 01 1/, /Hardware (?:Version ff 09 2|ff 09 2 [^]*?Version)/,
    /Software (?:Version ff 0a 2|ff 0a 2 [^]*?Version)/, /Serial Number ff 16 8/,
    /Battery Level 01 75 1 UINT8, Unit: %/,
    /Temperature 03 67 2 INT16, Unit: °C, Resolution: 0\.1 °C/,
    /Humidity 04 68 1 UINT8, Unit: %RH, Resolution: 0\.5 %RH/,
    /Byte 1-4: .*?UINT32, Unit: s Historical Data 20 ce 7 Byte 5-6: Temperature, INT16\/10, Unit: °C Byte 7: Humidity, UINT8\/2, Unit: %RH/
  ]) assert.match(table, field);
}

async function checkManual({ label, url, hash, pages, target, verify }, directory) {
  // Both files are extraction inputs. These generic Issue settings never generate a device Profile.
  const body = `### Device Vendor\n\nSandbox\n\n### Device Model\n\nPDF-Test\n\n### Product Manual/Datasheet Link\n\n${url}\n\n### LoRaWAN Class\n\nClass A\n\n### LoRaWAN Protocol Version\n\nLORAWAN_1_0_3\n\n### Uplink Data Examples\n\n01 02\n\n### Downlink Support\n\nNo - uplink only\n\n### BACnet Object Mapping Requirements\n\nReading -> AnalogInputObject`;
  const intake = parseIssue({ number: 1, title: '[Profile Request] Sandbox PDF-Test', body }, { allowExisting: true });
  assert.equal(intake.status, 'ready', intake.errors.join('\n'));
  assert.deepEqual(intake.bacnetMappingReferences, []);
  const source = await loadOfficialSource(intake);
  assert.equal(source.sha256, hash, label + ' PDF revision changed');
  assert.equal(source.pages, pages);
  const bundle = path.join(directory, 'bundle.json');
  fs.writeFileSync(bundle, JSON.stringify(buildSourceBundle({ intake, source })));
  const request = prepareAgentInput(bundle, directory);
  const text = fs.readFileSync(path.join(directory, 'official-document.txt'), 'utf8');
  const selection = request.evidence.officialDocument.pdfSelection;
  assert(!selection.tableCandidates.includes(1));
  assert(selection.tableCandidates.includes(target));
  assert(!selection.omittedPages.includes(target));
  assert(text.length <= MAX_SOURCE_TEXT);
  verify(text);
  console.log(`PASS ${label}: located page ${target}/${pages}; ${text.length} characters; ${selection.omittedPages.length} pages omitted; SHA-256 ${hash}`);
}

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pdf-manual-'));
  try {
    await checkManual({
      label: 'WXT530 table 62 (20 registers)',
      url: 'https://download.ambismart.io/Vaisala/WXT530_v386/WXT530-M211840EN-G-User%27s%20Guide.pdf',
      hash: '104956f5632a2a19aa674b2b0c9feb8e4da34d1929b306f087e1f29256b2d774',
      pages: 228, target: 178, verify: checkWeatherRegisters
    }, directory);
    await checkManual({
      label: 'EM320-TH uplink table (10 fields; original Device Type mapping accepted, swapped Class A/C rejected)',
      url: 'https://lora-alliance.org/wp-content/uploads/2022/11/EM320-TH-User-Guide-V1.2.pdf',
      hash: '8c1fa46f3ba630f7288a0bb07986f0910d076f5a556b7737aa2948b7620c8c13',
      pages: 33, target: 27, verify: checkSensorUplink
    }, directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}

module.exports = { checkEM320DeviceTypeSwap };
