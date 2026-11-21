const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {verifyReport,isSandboxAppRun,finalizeReport,isAcceptedSandboxSummary}=require('../scripts/ci/verify-image-security');
const image='speedfeast-lifecycle-candidate:'+'a'.repeat(40);
const digest='sha256:'+'b'.repeat(64);
const now=Date.parse('2026-10-07T18:00:00Z');
function sample(){return {image,configDigest:digest,now,
  database:{Version:2,UpdatedAt:'2026-10-07T16:00:00Z'},
  report:{ArtifactName:image,ArtifactType:'container_image',Metadata:{ImageID:digest,OS:{Family:'debian',Name:'13',EOSL:false}},
    Results:[{Class:'os-pkgs',Packages:Array.from({length:10},(_,i)=>({Name:'package-'+i})),Vulnerabilities:[]}]}};}
test('OS gate binds exact image, fresh DB and visible package inventory',()=>{
  const s=sample(),result=verifyReport(s);assert.equal(result.outcome,'OS_HIGH_CRITICAL_ZERO');
  for(const mutate of [s=>s.report.Metadata.ImageID='sha256:'+'c'.repeat(64),s=>s.database.UpdatedAt='2026-10-01T00:00:00Z',
    s=>s.report.Results[0].Packages=[],s=>s.report.Metadata.OS.Family='unknown',s=>s.report.Metadata.OS.EOSL=true]){
    const candidate=sample();mutate(candidate);assert.throws(()=>verifyReport(candidate));
  }
});
test('unfixed HIGH and CRITICAL findings remain deployment blockers',()=>{
  const s=sample();s.report.Results[0].Vulnerabilities=[{Severity:'HIGH',FixedVersion:''},{Severity:'CRITICAL'}];
  const result=verifyReport(s);assert.equal(result.outcome,'HIGH_CRITICAL_FINDINGS');
  assert.deepEqual(result.findingSeverityCounts,{HIGH:1,CRITICAL:1});assert.equal(result.ignoreUnfixedAllowed,false);
});
test('an available zlib fix does not excuse either HIGH finding in an old image',()=>{
  const s=sample();
  s.report.Results[0].Vulnerabilities=['CVE-2026-76844','CVE-2026-85091'].map(VulnerabilityID=>({
    VulnerabilityID,PkgName:'zlib1g',Severity:'HIGH',InstalledVersion:'1:1.3.dfsg+really1.3.1-1+b1',
    FixedVersion:'1:1.3.dfsg+really1.3.1-1+deb13u1'}));
  const result=verifyReport(s);assert.equal(result.outcome,'HIGH_CRITICAL_FINDINGS');
  assert.deepEqual(result.findingSeverityCounts,{HIGH:2,CRITICAL:0});
});
test('only the original app push accepts exactly the recorded Sandbox HIGH, never scanner failure',()=>{
  const commit='d'.repeat(40), appImage='speedfeast-app-candidate:'+commit;
  const env={GITHUB_EVENT_NAME:'push',GITHUB_REF:'refs/heads/main',GITHUB_RUN_ATTEMPT:'1',GITHUB_SHA:commit,
    GITHUB_WORKFLOW_REF:'veinyyxy/SpeedFeast_Backend_main/.github/workflows/backend-image-candidate.yml@refs/heads/main'};
  const event={repository:{id:1064124445},ref:env.GITHUB_REF,before:'1cd598f1fc7505813b311783b1a96b40c2a60251',
    after:commit,forced:false,created:false,deleted:false};
  const dockerfile=fs.readFileSync('Dockerfile','utf8');
  const context={image:appImage,env,event,dockerfile};
  assert.equal(isSandboxAppRun(context),true);
  for(const contextOverride of [
    {image},{env:{...env,GITHUB_EVENT_NAME:'workflow_dispatch'}},{env:{...env,GITHUB_RUN_ATTEMPT:'2'}},
    {event:{...event,forced:true}},{event:{...event,before:commit}},{event:{...event,repository:{id:123}}},
    {dockerfile:dockerfile.replace('cb87acc5','db87acc5')},
  ])assert.equal(isSandboxAppRun({...context,...contextOverride}),false);
  const known={Severity:'HIGH',VulnerabilityID:'CVE-2026-124709',PkgName:'libssl3t64',InstalledVersion:'3.5.7-1~deb13u3'};
  function decide(findings,scanExit=77,sandboxAppRun=true){
    const input=sample();input.image=input.report.ArtifactName=appImage;
    input.report.Results[0].Vulnerabilities=findings;
    return finalizeReport({summary:verifyReport(input),report:input.report,scanExit,sandboxAppRun});
  }
  const accepted=decide([known]);
  assert.equal(isAcceptedSandboxSummary(accepted),true);
  assert.deepEqual(accepted.findingSeverityCounts,{HIGH:1,CRITICAL:0});
  assert.equal(accepted.ignoredFindingsAllowed,false);
  for(const result of [
    decide([known],1),decide([known],0),decide([known],77,false),
    decide([known,known]),decide([{...known,Severity:'CRITICAL'}]),
    decide([{...known,VulnerabilityID:'CVE-2026-76844'}]),decide([{...known,InstalledVersion:'3.5.9-1~deb13u1'}]),
    decide([{...known,FixedVersion:'3.5.10'}]),
  ])assert.equal(result.outcome,'HIGH_CRITICAL_FINDINGS');
  assert.equal(decide([],0).outcome,'OS_HIGH_CRITICAL_ZERO');
});
test('scanner uses pinned binary and cannot consume repository exceptions or contact ECR',()=>{
  const source=fs.readFileSync('scripts/ci/check-image-security.sh','utf8');
  assert.ok(source.includes('v0.75.0/trivy_0.75.0_Linux-64bit.tar.gz'));
  assert.ok(source.includes('sha256sum --check --strict'));assert.ok(source.includes('--image-src docker'));
  assert.ok(source.includes('--ignorefile "$scanner/empty.ignore"'));
  for(const text of ['--ignore-unfixed','--skip-db-update','aws ','docker push'])assert.ok(!source.includes(text));
  for(const file of ['backend-image-candidate.yml','backend-lifecycle-image-candidate.yml']){
    const workflow=fs.readFileSync('.github/workflows/'+file,'utf8');
    assert.match(workflow,/run: npm audit --omit=dev --audit-level=high/);
    assert.ok(workflow.indexOf('check-image-security.sh "')>=0);
    assert.ok(workflow.indexOf('check-image-security.sh "')<workflow.indexOf('Record the exact checked and scanned image'));
    assert.ok(workflow.indexOf('Record the exact checked and scanned image')<workflow.indexOf('Export the exact checked image'));
    assert.doesNotMatch(workflow,/continue-on-error:/);
  }
});
test('lifecycle final layer is nonroot and contains patched Python plus minimal dynamic dependencies',()=>{
  const docker=fs.readFileSync('Dockerfile.lifecycle','utf8');
  const final=docker.split('FROM runtime-base AS lifecycle')[1];assert.ok(final);
  assert.ok(final.includes('USER 65532:65532'));assert.ok(final.includes('CVE-2026-19553 regression'));
  assert.ok(!final.includes('apt-get'));assert.ok(!final.includes('ldconfig'));assert.ok(!final.includes('RUN install'));
  const bundle=fs.readFileSync('scripts/ci/build-lifecycle-runtime.py','utf8');
  assert.ok(bundle.includes("'var/lib/dpkg/status.d'"));assert.ok(bundle.includes('upstreamPythonIsDebianPackage'));
  assert.ok(!bundle.includes('ignore-errors'));assert.ok(bundle.includes("'3.14.8'"));
  assert.ok(bundle.includes("(OUTPUT / 'tmp').chmod(0o1777)"));
  assert.ok(bundle.includes("('_tkinter', '_curses', 'readline', '_uuid')"));
  assert.ok(fs.readFileSync('scripts/ci/check-image-candidate.sh','utf8').includes('mode=1777'));
});
