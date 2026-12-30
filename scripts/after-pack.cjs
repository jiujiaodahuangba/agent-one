const fs = require('fs');
const path = require('path');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'win32') return;
  let ResEdit;
  try {
    ResEdit = require('resedit');
  } catch {
    return;
  }

  const exeName = `${context.packager.appInfo.productFilename}.exe`;
  const exePath = path.join(context.appOutDir, exeName);
  const icoPath = path.resolve(context.packager.projectDir, 'assets', 'icon.ico');
  if (!fs.existsSync(exePath) || !fs.existsSync(icoPath)) return;

  const data = fs.readFileSync(exePath);
  const exe = ResEdit.NtExecutable.from(data, { ignoreCert: true });
  const res = ResEdit.NtExecutableResource.from(exe);

  const iconFile = ResEdit.Data.IconFile.from(fs.readFileSync(icoPath));
  const existingGroups = ResEdit.Resource.IconGroupEntry.fromEntries(res.entries);
  const groupId = existingGroups[0]?.id ?? 1;
  const groupLang = existingGroups[0]?.lang ?? 1033;

  ResEdit.Resource.IconGroupEntry.replaceIconsForResource(
    res.entries,
    groupId,
    groupLang,
    iconFile.icons.map((item) => item.data),
  );

  const viList = ResEdit.Resource.VersionInfo.fromEntries(res.entries);
  if (viList.length > 0) {
    const vi = viList[0];
    const langs = vi.getAllLanguagesForStringValues();
    const langInfo = langs[0] || { lang: 1033, codepage: 1200 };
    const versionParts = String(context.packager.appInfo.version || '0.1.0')
      .split('.')
      .map((n) => Number(n) || 0);
    vi.setFileVersion(versionParts[0] || 0, versionParts[1] || 1, versionParts[2] || 0, 0, langInfo.lang);
    vi.setProductVersion(versionParts[0] || 0, versionParts[1] || 1, versionParts[2] || 0, 0, langInfo.lang);
    vi.setStringValues(langInfo, {
      CompanyName: 'Agent One',
      FileDescription: 'Agent One — Delivery Agent Workbench',
      ProductName: 'Agent One',
      InternalName: 'Agent One',
      OriginalFilename: exeName,
      LegalCopyright: 'Copyright © 2026 Agent One',
    });
    vi.outputToResourceEntries(res.entries);
  }

  res.outputResource(exe);
  const outBuf = Buffer.from(exe.generate());
  for (let attempt = 1; attempt <= 12; attempt++) {
    try {
      fs.writeFileSync(exePath, outBuf);
      break;
    } catch (err) {
      const retryable = err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES');
      if (!retryable || attempt === 12) throw err;
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
  console.log(`[afterPack] Embedded icon & version info into ${exePath}`);
};
