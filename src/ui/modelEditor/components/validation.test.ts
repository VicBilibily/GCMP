import test from 'node:test';
import assert from 'node:assert/strict';
import type { EditorState } from '../app';
import { collectFormData, validateForm } from './validation';
import { parseEditorJSON, validateCustomHeaders, validateNativeTools } from '../utils';

interface MockCheckbox {
    value: string;
    checked: boolean;
}

interface MockElement {
    value?: string;
    checked?: boolean;
    textContent?: string;
    style?: { display: string };
    focus?: () => void;
    scrollIntoView?: () => void;
    closest?: () => { style: { display: string } } | null;
    querySelectorAll?: () => MockCheckbox[];
}

interface MockDocument {
    getElementById(id: string): MockElement | null;
}

Reflect.set(globalThis, 'window', { __VS_CODE_LOCALE__: 'zh-cn' });

test('native tool arrays validate and format without dropping provider options', () => {
    const tools = [{ type: 'x_search', allowed_x_handles: ['example'] }, { type: 'code_interpreter' }];
    const content = JSON.stringify(tools);
    assert.deepEqual(parseEditorJSON('nativeTools', content), tools);
    assert.equal(validateNativeTools(content), null);
    assert.throws(() => parseEditorJSON('extraBody', content));
    for (const invalid of ['{}', '[{}]', '[{"type":"web_search","maxUses":0}]']) {
        assert.throws(() => parseEditorJSON('nativeTools', invalid));
        assert.ok(validateNativeTools(invalid));
    }
});

function createCheckbox(value: string, checked: boolean) {
    return { value, checked };
}

function createFormGroup(display = 'block') {
    return { style: { display } };
}

function createField(value = ''): MockElement {
    const group = createFormGroup();
    return {
        value,
        focus: () => undefined,
        closest: () => group
    };
}

function installMockDocument(values: Record<string, MockElement | undefined>): void {
    const documentStub: MockDocument = {
        getElementById(id: string) {
            return values[id] ?? null;
        }
    };
    Reflect.set(globalThis, 'document', documentStub);
}

function createEditorState(limit: string, extras?: Partial<EditorState['model']>): EditorState {
    return {
        model: {
            id: 'compatible:test-model',
            name: 'Test Model',
            provider: 'custom-provider',
            tooltip: 'tooltip',
            baseUrl: 'https://api.example.com/v1',
            endpoint: '',
            modelsEndpoint: '',
            proxy: '',
            apiKey: '',
            model: 'upstream-model',
            sdkMode: 'openai',
            maxInputTokens: 128000,
            maxOutputTokens: 4096,
            toolCalling: true,
            imageInput: false,
            serviceTier: [],
            useInstructions: undefined,
            cacheTtl: '',
            webSearchTool: undefined,
            webSearchToolConfig: '',
            nativeTools: '',
            reasoningEffort: ['medium'],
            reasoningDefault: '',
            limit,
            limitRpm: '',
            limitParallel: '',
            tokenPricing: '',
            customHeader: '',
            extraBody: '',
            ...extras
        },
        isCreateMode: false,
        providers: [],
        availableModels: [],
        isLoadingModels: false
    };
}

for (const sdkMode of ['openai', 'openai-responses']) {
    for (const useRoleDeveloper of [true, false]) {
        test(`WS-LOOP-01: collectFormData preserves Responses options (${sdkMode}, developer=${useRoleDeveloper})`, () => {
            installMockDocument({
                modelId: { value: 'compatible:test-model' },
                modelName: { value: 'Test Model Updated' },
                provider: { value: 'custom-provider' },
                modelTooltip: { value: 'tooltip' },
                requestModel: { value: 'upstream-model' },
                baseUrl: { value: 'https://api.example.com/v1' },
                endpoint: { value: '' },
                modelsEndpoint: { value: '' },
                proxy: { value: '' },
                apiKey: { value: '' },
                sdkMode: { value: sdkMode },
                maxInputTokens: { value: '128000' },
                maxOutputTokens: { value: '4096' },
                toolCalling: { checked: true },
                imageInput: { checked: false },
                serviceTierOptions: { querySelectorAll: () => [] },
                useInstructions: { checked: false },
                useRoleDeveloper: { checked: useRoleDeveloper },
                useWebSocket: { checked: true },
                webSearchTool: { checked: false },
                webSearchToolConfig: createField(''),
                nativeTools: createField(''),
                reasoningEffortOptions: { querySelectorAll: () => [createCheckbox('medium', true)] },
                reasoningDefault: { value: '' },
                customHeader: { value: '{"X-Remove":null}' },
                extraBody: { value: '' },
                limitRpm: { value: '60' },
                limitParallel: { value: '2' }
            });

            const formData = collectFormData(
                createEditorState('{"rpm":60,"parallel":2}', {
                    limitRpm: '60',
                    limitParallel: '2',
                    useRoleDeveloper: !useRoleDeveloper,
                    tokenPricing: '{"pricing":[0.1,0.2]}'
                })
            );

            assert.ok(formData);
            assert.equal(formData?.name, 'Test Model Updated');
            assert.equal(formData?.limit, '{"rpm":60,"parallel":2}');
            assert.equal(formData?.tokenPricing, '{"pricing":[0.1,0.2]}');
            assert.equal(formData?.customHeader, '{"X-Remove":null}');
            assert.equal(formData?.useWebSocket, sdkMode === 'openai-responses' ? true : undefined);
            assert.equal(
                formData?.useRoleDeveloper,
                sdkMode === 'openai-responses' ? useRoleDeveloper : !useRoleDeveloper
            );
            assert.deepEqual(formData?.reasoningEffort, ['medium']);
            assert.equal(validateForm(), true);
        });
    }
}

test('validateCustomHeaders accepts string and null values only', () => {
    assert.equal(validateCustomHeaders('{"X-Keep":"value","X-Remove":null}'), null);
    assert.match(validateCustomHeaders('{"X-Invalid":123}') ?? '', /字符串或 null/);
});

test('collectFormData preserves hidden limit fields while updating visible limit fields', () => {
    installMockDocument({
        modelId: { value: 'compatible:test-model' },
        modelName: { value: 'Test Model Updated' },
        provider: { value: 'custom-provider' },
        modelTooltip: { value: 'tooltip' },
        requestModel: { value: 'upstream-model' },
        baseUrl: { value: 'https://api.example.com/v1' },
        endpoint: { value: '' },
        modelsEndpoint: { value: '' },
        proxy: { value: '' },
        apiKey: { value: '' },
        sdkMode: { value: 'openai' },
        maxInputTokens: { value: '128000' },
        maxOutputTokens: { value: '4096' },
        toolCalling: { checked: true },
        imageInput: { checked: false },
        serviceTierOptions: { querySelectorAll: () => [] },
        useInstructions: { checked: false },
        webSearchTool: { checked: false },
        webSearchToolConfig: { value: '' },
        nativeTools: { value: '' },
        reasoningEffortOptions: { querySelectorAll: () => [createCheckbox('medium', true)] },
        reasoningDefault: { value: '' },
        customHeader: { value: '' },
        extraBody: { value: '' },
        limitRpm: { value: '60' },
        limitParallel: { value: '2' }
    });

    const formData = collectFormData(
        createEditorState('{"rps":2,"tpm":120000,"parallel":4}', {
            limitParallel: '4'
        })
    );

    assert.equal(formData?.limit, '{"rps":2,"tpm":120000,"parallel":2,"rpm":60}');
});

test('collectFormData preserves explicit zero as unlimited for visible limit fields', () => {
    installMockDocument({
        modelId: { value: 'compatible:test-model' },
        modelName: { value: 'Test Model Updated' },
        provider: { value: 'custom-provider' },
        modelTooltip: { value: 'tooltip' },
        requestModel: { value: 'upstream-model' },
        baseUrl: { value: 'https://api.example.com/v1' },
        endpoint: { value: '' },
        modelsEndpoint: { value: '' },
        proxy: { value: '' },
        apiKey: { value: '' },
        sdkMode: { value: 'openai' },
        maxInputTokens: { value: '128000' },
        maxOutputTokens: { value: '4096' },
        toolCalling: { checked: true },
        imageInput: { checked: false },
        serviceTierOptions: { querySelectorAll: () => [] },
        useInstructions: { checked: false },
        webSearchTool: { checked: false },
        webSearchToolConfig: { value: '' },
        nativeTools: { value: '' },
        reasoningEffortOptions: { querySelectorAll: () => [createCheckbox('medium', true)] },
        reasoningDefault: { value: '' },
        customHeader: { value: '' },
        extraBody: { value: '' },
        limitRpm: { value: '0' },
        limitParallel: { value: '0' }
    });

    const formData = collectFormData(
        createEditorState('{"rpm":0,"parallel":0}', {
            limitRpm: '0',
            limitParallel: '0'
        })
    );

    assert.equal(formData?.limit, '{"rpm":0,"parallel":0}');
});

test('validateForm rejects decimal visible limit fields', () => {
    const globalErrorBanner: MockElement = {
        style: { display: 'none' },
        scrollIntoView: () => undefined
    };
    const globalErrorMessage: MockElement = { textContent: '' };

    installMockDocument({
        globalErrorBanner,
        globalErrorMessage,
        modelId: createField('compatible:test-model'),
        modelName: createField('Test Model'),
        provider: createField('custom-provider'),
        baseUrl: createField('https://api.example.com/v1'),
        endpoint: createField(''),
        modelsEndpoint: createField(''),
        proxy: createField(''),
        maxInputTokens: createField('128000'),
        maxOutputTokens: createField('4096'),
        customHeader: createField(''),
        extraBody: createField(''),
        limitRpm: createField('60'),
        limitParallel: createField('1.5'),
        webSearchToolConfig: createField(''),
        nativeTools: createField('')
    });

    assert.equal(validateForm(), false);
    assert.equal(globalErrorBanner.style?.display, 'flex');
    assert.equal(globalErrorMessage.textContent, '限流配置的值必须是大于等于 0 的整数。');
});
