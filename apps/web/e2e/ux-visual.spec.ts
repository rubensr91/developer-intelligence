import { expect,test } from '@playwright/test';
import { CHECKED_AT,DEMO_SOURCE,demoJob,installApiMocks,jobsResponse } from './support/api-mocks';

const jobs=jobsResponse([
  demoJob({id:'fixture-1',title:'Senior Frontend Engineer · Angular'}),
  demoJob({id:'fixture-2',title:'Full Stack Engineer · Node.js',country:'DE',workplaceType:'hybrid',requirements:['TypeScript','Diseño de APIs']}),
  demoJob({id:'fixture-3',title:'Software Engineer · Plataforma',country:'ES',workplaceType:'remote',salary:undefined,requirements:['Docker','CI/CD']}),
]);
const radar={status:'ok' as const,checkedAt:CHECKED_AT,failedSources:[],items:[
  {title:'Angular: novedades de ejemplo',source:'angular/angular',url:'https://github.com/angular/angular/releases/tag/example',publishedAt:CHECKED_AT,categories:['Frontend']},
  {title:'TypeScript: actualización de ejemplo',source:'microsoft/TypeScript',url:'https://github.com/microsoft/TypeScript/releases/tag/example',publishedAt:CHECKED_AT,categories:['Lenguajes']},
]};
const skills={status:'partial' as const,checkedAt:CHECKED_AT,failedSources:['fixture-source'],taxonomyVersion:1,totalJobs:3,jobsWithRequirements:3,jobsWithRecognizedSkills:2,items:[
  {id:'docker',label:'Docker',inProfile:false,jobCount:2,frequency:2/3,recommendation:'review' as const,evidence:[{id:'fixture-3',title:jobs.items[2].title,url:jobs.items[2].url,source:DEMO_SOURCE}]},
  {id:'typescript',label:'TypeScript',inProfile:true,jobCount:1,frequency:1/3,recommendation:'maintain' as const,evidence:[]},
]};
for(const [name,width,height] of [['desktop',1440,1000],['tablet',800,1024],['mobile',390,844]] as const){
  test('visual capture '+name+' from synthetic API only',async({page},info)=>{
    await page.setViewportSize({width,height});
    const mock=await installApiMocks(page,{jobs,radar,skills});
    await page.goto('/#resumen');
    await expect(page.getByRole('region',{name:'Job Intelligence'}).getByRole('link',{name:jobs.items[0].title})).toBeVisible();
    await expect(page.getByRole('region',{name:'AI Radar'}).getByRole('link',{name:radar.items[0].title})).toBeVisible();
    await expect(page.getByRole('region',{name:'Skill Gap Analyzer'}).getByRole('heading',{name:'Docker'})).toBeVisible();
    await page.evaluate(()=>document.fonts.ready);
    await page.screenshot({path:info.outputPath('dashboard-'+name+'.png'),fullPage:true,animations:'disabled',caret:'hide'});
    expect(mock.externalRequests).toEqual([]);expect(mock.unexpectedApiRequests).toEqual([]);
  });
}
test('visual capture light from synthetic API only',async({page},info)=>{
  await page.setViewportSize({width:1440,height:1000});
  const mock=await installApiMocks(page,{jobs,radar,skills});
  await page.goto('/#resumen');
  await expect(page.getByRole('region',{name:'Skill Gap Analyzer'}).getByRole('heading',{name:'Docker'})).toBeVisible();
  await page.getByRole('button',{name:'Tema claro'}).click();
  await expect(page.getByRole('button',{name:'Tema claro'})).toHaveAttribute('aria-pressed','true');
  await page.screenshot({path:info.outputPath('dashboard-light.png'),fullPage:true,animations:'disabled',caret:'hide'});
  expect(mock.externalRequests).toEqual([]);expect(mock.unexpectedApiRequests).toEqual([]);
});
