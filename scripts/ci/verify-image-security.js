'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const check=(condition,message)=>{if(!condition)throw new Error(message);};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const sandboxBase='sha256:cb87acc574abe719b6e5c547384defa2f7b1f24af9605d3f618cf852495d8be2';
const sandboxFinding={id:'CVE-2026-124709',package:'libssl3t64',version:'3.5.7-1~deb13u3',baseDigest:sandboxBase};
const sandboxOutcome='OS_SANDBOX_SINGLE_HIGH_ACCEPTED';
const sandboxReleaseParent='421cee3da3299b95d0fcebd618e900b77b2fcfa0';
const sandboxReleaseBase='sha256:29ee70762214fe8190cea04ef1c0a84a8365879e047ce8f911ae5a5ab2355fa2';
const sandboxReleaseOutcome='OS_SANDBOX_TWO_HIGH_ACCEPTED';
const sandboxReleaseScope='T42_TENANT_SANDBOX_ECR_RELEASE';
const sandboxReleaseIds=new Set(['CVE-2026-107494','CVE-2026-124709']);
const sandboxReleasePackage='libssl3t64';
const sandboxReleaseVersion='3.5.9-1~deb13u1';
// This approval is for the original app candidate after one exact main push.
// Never pass it as a workflow input or forward the result into normal publication.
function isSandboxAppRun({image,env,event,dockerfile}){
  return env.GITHUB_EVENT_NAME==='push'&&env.GITHUB_REF==='refs/heads/main'&&env.GITHUB_RUN_ATTEMPT==='1'&&
    env.GITHUB_WORKFLOW_REF==='veinyyxy/SpeedFeast_Backend_main/.github/workflows/backend-image-candidate.yml@refs/heads/main'&&
    /^speedfeast-app-candidate:[a-f0-9]{40}$/.test(image)&&image===`speedfeast-app-candidate:${env.GITHUB_SHA}`&&
    event?.repository?.id===1064124445&&event.ref===env.GITHUB_REF&&event.before==='1cd598f1fc7505813b311783b1a96b40c2a60251'&&
    event.after===env.GITHUB_SHA&&event.forced===false&&event.created===false&&event.deleted===false&&
    dockerfile.split(/\r?\n/).includes(`FROM gcr.io/distroless/cc-debian13:nonroot@${sandboxBase} AS runtime`);
}
function isAcceptedSandboxSummary(scan){
  return scan.outcome===sandboxOutcome&&scan.findingSeverityCounts?.HIGH===1&&scan.findingSeverityCounts?.CRITICAL===0&&
    scan.os?.Family==='debian'&&/^13(\.\d+)*$/.test(scan.os.Name)&&
    Object.entries(sandboxFinding).every(([key,value])=>scan.sandboxException?.[key]===value);
}
function isSandboxReleaseRun({image,env,event,dockerfile}){
  return env.GITHUB_EVENT_NAME==='push'&&env.GITHUB_REF==='refs/heads/main'&&env.GITHUB_RUN_ATTEMPT==='1'&&
    env.GITHUB_WORKFLOW_REF==='veinyyxy/SpeedFeast_Backend_main/.github/workflows/backend-ecr-release.yml@refs/heads/main'&&
    /^speedfeast-app-candidate:[a-f0-9]{40}$/.test(image)&&image===`speedfeast-app-candidate:${env.GITHUB_SHA}`&&
    event?.repository?.id===1064124445&&event.ref===env.GITHUB_REF&&event.before===sandboxReleaseParent&&
    event.after===env.GITHUB_SHA&&event.forced===false&&event.created===false&&event.deleted===false&&
    dockerfile.split(/\r?\n/).includes(`FROM gcr.io/distroless/cc-debian13:nonroot@${sandboxReleaseBase} AS runtime`);
}
function isAcceptedSandboxReleaseSummary(scan){
  const exception=scan.sandboxException;
  const count=scan.findingSeverityCounts?.HIGH;
  const findings=exception?.findings;
  return scan.outcome===sandboxReleaseOutcome&&scan.findingSeverityCounts?.CRITICAL===0&&
    scan.os?.Family==='debian'&&/^13(\.\d+)*$/.test(scan.os.Name)&&
    exception?.scope===sandboxReleaseScope&&exception.baseDigest===sandboxReleaseBase&&
    Number.isInteger(count)&&count>=1&&count<=sandboxReleaseIds.size&&Array.isArray(findings)&&findings.length===count&&
    new Set(findings.map(finding=>finding.id)).size===count&&findings.every(finding=>
      sandboxReleaseIds.has(finding.id)&&finding.package===sandboxReleasePackage&&finding.version===sandboxReleaseVersion);
}
function verifyReport({report,database,image,configDigest,now=Date.now()}){
  check(report.ArtifactName===image&&report.ArtifactType==='container_image'&&
    report.Metadata?.ImageID===configDigest&&report.Metadata?.OS?.Family==='debian'&&
    /^(12|13)(\.\d+)*$/.test(report.Metadata.OS.Name)&&report.Metadata.OS.EOSL!==true,
  'Security report image/OS identity mismatch or unsupported OS');
  const age=now-Date.parse(database.UpdatedAt);
  check(database.Version===2&&Number.isFinite(age)&&age>=-300000&&age<=48*60*60*1000,
    'Security database missing, future-dated or stale');
  const results=(report.Results||[]).filter(r=>r.Class==='os-pkgs');
  check(results.length===1&&Array.isArray(results[0].Packages)&&results[0].Packages.length>=10,
    'OS package inventory missing; scanner metadata must not be removed');
  const counts={HIGH:0,CRITICAL:0};
  for(const finding of results[0].Vulnerabilities||[]){
    check(['HIGH','CRITICAL'].includes(finding.Severity),'Unexpected severity scope');
    counts[finding.Severity]++;
  }
  return {schemaVersion:1,outcome:counts.HIGH||counts.CRITICAL?'HIGH_CRITICAL_FINDINGS':'OS_HIGH_CRITICAL_ZERO',
    scanner:'Trivy',scannerVersion:'0.75.0',scannerArchiveSha256:'c6e65abddb348e25f10549df887045629cf28cc72453cd1c63acb717316b3f3f',
    scope:'os',imageConfigDigest:configDigest,os:report.Metadata.OS,packageCount:results[0].Packages.length,
    findingSeverityCounts:counts,databaseUpdatedAt:database.UpdatedAt,
    ignoredFindingsAllowed:false,ignoreUnfixedAllowed:false,ecrScanPerformed:false,cloudMutationPerformed:false};
}
async function fileSha(file){const h=createHash('sha256');for await(const chunk of fs.createReadStream(file))h.update(chunk);return h.digest('hex');}
function finalizeReport({summary,report,scanExit,sandboxAppRun,sandboxReleaseRun}){
  const findings=report.Results.find(r=>r.Class==='os-pkgs')?.Vulnerabilities||[];
  const finding=findings[0];
  if(sandboxAppRun&&scanExit===77&&summary.findingSeverityCounts.HIGH===1&&summary.findingSeverityCounts.CRITICAL===0&&
      /^13(\.\d+)*$/.test(summary.os.Name)&&findings.length===1&&finding.VulnerabilityID===sandboxFinding.id&&
      finding.PkgName===sandboxFinding.package&&finding.InstalledVersion===sandboxFinding.version&&
      [undefined,null,''].includes(finding.FixedVersion)){
    return {...summary,outcome:sandboxOutcome,sandboxException:sandboxFinding};
  }
  if(sandboxReleaseRun&&scanExit===77&&findings.every(row=>row.Severity==='HIGH'&&row.DataSource?.ID==='debian'&&
      [undefined,null,''].includes(row.FixedVersion))){
    const accepted={...summary,outcome:sandboxReleaseOutcome,sandboxException:{scope:sandboxReleaseScope,
      baseDigest:sandboxReleaseBase,findings:findings.map(row=>({id:row.VulnerabilityID,package:row.PkgName,
        version:row.InstalledVersion})).sort((a,b)=>a.id.localeCompare(b.id))}};
    if(isAcceptedSandboxReleaseSummary(accepted))return accepted;
  }
  return summary;
}
function currentSandboxRun(image,checkRun){
  if(!image.startsWith('speedfeast-app-')||process.env.GITHUB_EVENT_NAME!=='push')return false;
  return checkRun({image,env:process.env,event:JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH)),
    dockerfile:fs.readFileSync('Dockerfile','utf8')});
}
function currentSandboxAppRun(image){return currentSandboxRun(image,isSandboxAppRun);}
async function main(){
  const [image,output,cache,exitCode]=process.argv.slice(2);
  check(/^speedfeast-(app|lifecycle)-candidate:[a-f0-9]{40}$/.test(image||'')&&
    path.isAbsolute(output||'')&&path.isAbsolute(cache||''),'Bad security gate inputs');
  const reportBytes=fs.readFileSync(path.join(output,'os-scan.json'));
  const databaseBytes=fs.readFileSync(path.join(cache,'db/metadata.json'));
  const inspected=JSON.parse(fs.readFileSync(path.join(output,'image-inspect.json')));
  check(inspected.length===1&&/^sha256:[a-f0-9]{64}$/.test(inspected[0].Id),'Image inspection invalid');
  const report=JSON.parse(reportBytes);
  const original=verifyReport({report,database:JSON.parse(databaseBytes),image,configDigest:inspected[0].Id});
  const scanExit=Number(exitCode);
  const hasFindings=original.outcome==='HIGH_CRITICAL_FINDINGS';
  const summary=finalizeReport({summary:original,report,scanExit,
    sandboxAppRun:hasFindings&&currentSandboxAppRun(image),
    sandboxReleaseRun:hasFindings&&currentSandboxRun(image,isSandboxReleaseRun)});
  Object.assign(summary,{reportSha256:sha(reportBytes),databaseMetadataSha256:sha(databaseBytes),
    databaseSha256:await fileSha(path.join(cache,'db/trivy.db'))});
  fs.writeFileSync(path.join(output,'os-scan-summary.json'),JSON.stringify(summary),{flag:'wx'});
  console.log(JSON.stringify(summary));
  check((scanExit===0&&summary.outcome==='OS_HIGH_CRITICAL_ZERO')||isAcceptedSandboxSummary(summary)||isAcceptedSandboxReleaseSummary(summary),
    'Trivy OS HIGH/CRITICAL gate failed; no candidate promotion');
}
module.exports={verifyReport,isSandboxAppRun,currentSandboxAppRun,finalizeReport,isAcceptedSandboxSummary,
  isSandboxReleaseRun,isAcceptedSandboxReleaseSummary};
if(require.main===module)main().catch(error=>{console.error(error.message);process.exitCode=1;});
