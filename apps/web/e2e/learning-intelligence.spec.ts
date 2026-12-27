import { expect, test } from '@playwright/test';
import { installApiMocks } from './support/api-mocks';
import { LEARNING_MODULES, parseLearningProgress } from '../src/learning-catalog';

test('catalog has twelve unique modules and validates stored progress', () => {
 expect(LEARNING_MODULES).toHaveLength(12);
 expect(new Set(LEARNING_MODULES.map(m => m.id)).size).toBe(12);
 expect(parseLearningProgress('["planning","planning","unknown"]')).toEqual(['planning']);
 expect(parseLearningProgress('{')).toEqual([]);
 expect(parseLearningProgress('{}')).toEqual([]);
});

test('learning navigation and progress survive reload', async ({page}) => {
 await installApiMocks(page, {});
 await page.goto('/#resumen');
 await page.getByRole('link', {name:'Learning Intelligence'}).click();
 await expect(page).toHaveURL(/#aprendizaje$/);
 await expect(page.getByRole('heading', {name:'Learning Intelligence'})).toBeVisible();
 await page.getByRole('button', {name:'Ejecución persistente'}).click();
 await page.getByRole('checkbox', {name:'Marcar módulo como completado'}).check();
 await expect(page.getByRole('progressbar')).toHaveAttribute('value','1');
 await page.reload();
 await page.getByRole('button', {name:'Ejecución persistente · Completado'}).click();
 await expect(page.getByRole('checkbox', {name:'Marcar módulo como completado'})).toBeChecked();
 await page.getByRole('checkbox', {name:'Marcar módulo como completado'}).uncheck();
 await expect(page.getByRole('progressbar')).toHaveAttribute('value','0');
});
