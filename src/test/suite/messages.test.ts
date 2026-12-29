import * as assert from 'assert';
import * as cp from 'child_process';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { Messages } from '../../utils/messages';
import { CloudflareApiService } from '../../services/cloudflareApi';

suite('Messages Test Suite', () => {
    let showInfoStub: sinon.SinonStub;
    let showWarningStub: sinon.SinonStub;
    let showErrorStub: sinon.SinonStub;

    setup(() => {
        // Stub VSCode window methods
        showInfoStub = sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);
        showWarningStub = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
        showErrorStub = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
    });

    teardown(() => {
        // Restore stubs
        sinon.restore();
    });

    test('Error Messages Format', () => {
        const errorMessages = {
            TUNNEL_CREATE_FAILED: 'Failed to create tunnel: {0}',
            TUNNEL_START_FAILED: 'Failed to start tunnel: {0}',
            INVALID_CONFIG: 'Invalid tunnel configuration: {0}'
        };

        // Test message formatting
        const error = 'test error';
        const formattedMessage = errorMessages.TUNNEL_CREATE_FAILED.replace('{0}', error);
        assert.strictEqual(formattedMessage, 'Failed to create tunnel: test error');
    });

    test('Success Messages Format', () => {
        const successMessages = {
            TUNNEL_CREATED: 'Tunnel {0} created successfully',
            TUNNEL_STARTED: 'Tunnel {0} started successfully',
            CONFIG_SAVED: 'Configuration saved successfully'
        };

        // Test message formatting
        const tunnelName = 'test-tunnel';
        const formattedMessage = successMessages.TUNNEL_CREATED.replace('{0}', tunnelName);
        assert.strictEqual(formattedMessage, 'Tunnel test-tunnel created successfully');
    });

    test('Info Messages Format', () => {
        const infoMessages = {
            TUNNEL_STARTING: 'Starting tunnel {0}...',
            TUNNEL_STOPPING: 'Stopping tunnel {0}...',
            LOADING_CONFIG: 'Loading configuration...'
        };

        // Test message formatting
        const tunnelName = 'test-tunnel';
        const formattedMessage = infoMessages.TUNNEL_STARTING.replace('{0}', tunnelName);
        assert.strictEqual(formattedMessage, 'Starting tunnel test-tunnel...');
    });

    test('Profile message strings are correctly formatted', () => {
        const profileName = 'test-profile';
        
        assert.strictEqual(
            Messages.PROFILE_CREATED(profileName),
            `Profile "${profileName}" created successfully`
        );
        
        assert.strictEqual(
            Messages.PROFILE_DELETED(profileName),
            `Profile "${profileName}" deleted successfully`
        );
        
        assert.strictEqual(
            Messages.PROFILE_API_KEY_UPDATED(profileName),
            `API key updated for profile "${profileName}"`
        );
        
        assert.strictEqual(
            Messages.PROFILE_SWITCHED(profileName),
            `Switched to profile "${profileName}"`
        );
    });

    test('Tunnel message strings are correctly formatted', () => {
        const tunnelName = 'test-tunnel';
        const hostname = 'example.com';
        const port = 8080;
        
        assert.strictEqual(
            Messages.TUNNEL_CREATED(tunnelName),
            `Tunnel "${tunnelName}" has been created.`
        );
        
        assert.strictEqual(
            Messages.TUNNEL_DELETED(tunnelName),
            `Tunnel "${tunnelName}" has been deleted.`
        );
        
        assert.strictEqual(
            Messages.TUNNEL_STARTED(tunnelName, hostname, port),
            `Tunnel "${tunnelName}" is now running at ${hostname} (port ${port}).`
        );
        
        assert.strictEqual(
            Messages.TUNNEL_STOPPED(tunnelName),
            `Tunnel "${tunnelName}" has been stopped.`
        );
    });

    test('Quick tunnel message strings are correctly formatted', () => {
        const tunnelName = 'test-quick-tunnel';
        const port = 8080;
        const url = 'https://example.com';
        
        // With name and port
        assert.strictEqual(
            Messages.QUICK_TUNNEL_STARTING(tunnelName, port),
            `Starting quick tunnel "${tunnelName}" on port ${port}...`
        );
        
        // Without name
        assert.strictEqual(
            Messages.QUICK_TUNNEL_STARTING(undefined, port),
            `Starting quick tunnel on port ${port}...`
        );
        
        // With name and port
        assert.strictEqual(
            Messages.QUICK_TUNNEL_CREATED(tunnelName, port),
            `Quick tunnel "${tunnelName}" created successfully on port ${port}`
        );
        
        // With name and url
        assert.strictEqual(
            Messages.QUICK_TUNNEL_RUNNING(url, tunnelName),
            `Quick tunnel "${tunnelName}" is running at ${url}.`
        );
        
        // With just url
        assert.strictEqual(
            Messages.QUICK_TUNNEL_RUNNING(url),
            `Quick tunnel is running at ${url}.`
        );
    });

    test('Error message objects are correctly formatted', () => {
        const error = new Error('Test error');
        
        assert.strictEqual(Messages.ERROR_CREATE_PROFILE(error), 'Failed to create profile: Test error');
        assert.strictEqual(Messages.ERROR_CREATE_TUNNEL(error), 'Failed to create tunnel: Test error');
    });

    test('Service path messages are correctly formatted', () => {
        // Test docker compose generated with file path
        const filePath = '/path/to/docker-compose.yml';
        assert.strictEqual(
            Messages.DOCKER_COMPOSE_GENERATED(filePath),
            `Docker Compose and environment files generated at /path/to`
        );
        
        // Test docker compose generated with untitled files
        assert.strictEqual(
            Messages.DOCKER_COMPOSE_GENERATED('New untitled files'),
            'Docker Compose and environment files generated in new editors'
        );
        
        // Test system service generated
        const systemServiceResult = {
            type: 'workspace' as const,
            servicePath: '/path/to/service.service',
            envPath: '/path/to/.env'
        };
        
        assert.strictEqual(
            Messages.SYSTEM_SERVICE_GENERATED(systemServiceResult),
            `System service files have been created at:\n- ${systemServiceResult.servicePath}\n- ${systemServiceResult.envPath}`
        );
        
        // Test untitled system service
        const untitledSystemServiceResult = {
            type: 'untitled' as const
        };
        
        assert.strictEqual(
            Messages.SYSTEM_SERVICE_GENERATED(untitledSystemServiceResult),
            'System service files have been created as untitled files in the editor.'
        );
    });

    test('cloudflared dialogs carry the approved text', () => {
    const needed = 'Tunnelfy needs cloudflared, and it was not found.';

    assert.deepStrictEqual(Messages.CLOUDFLARED_OFFER('2026.12.2', 40_733_367), {
      message: needed,
      detail:
        "cloudflared is Cloudflare's tunnel program. Download gets version 2026.12.2 (41 MB) from " +
        "Cloudflare's release page on GitHub, checks it, and keeps it in Tunnelfy's own storage on the " +
        'machine where Tunnelfy runs. Your PATH is not changed and no administrator rights are needed.',
    });
    assert.deepStrictEqual(Messages.CLOUDFLARED_NO_BUILD('Windows on ARM'), {
      message: needed,
      detail:
        'Cloudflare publishes no cloudflared for Windows on ARM, so Tunnelfy cannot download it. ' +
        'Install cloudflared yourself, then try again.',
    });
    assert.strictEqual(Messages.CLOUDFLARED_DOWNLOAD_ACTION, 'Download');
    assert.strictEqual(Messages.CLOUDFLARED_RETRY_ACTION, 'Try Again');
    assert.strictEqual(Messages.CLOUDFLARED_INSTALL_ACTION, 'Installation Instructions');
  });

  test('the system without a build is named in words', () => {
    assert.strictEqual(Messages.CLOUDFLARED_SYSTEM_NAME('win32', 'arm64'), 'Windows on ARM');
    assert.strictEqual(Messages.CLOUDFLARED_SYSTEM_NAME('linux', 'ppc64'), 'Linux on ppc64');
    assert.strictEqual(Messages.CLOUDFLARED_SYSTEM_NAME('darwin', 'ia32'), 'macOS on ia32');
    assert.strictEqual(Messages.CLOUDFLARED_SYSTEM_NAME('freebsd', 'x64'), 'freebsd x64');
  });

  test('cloudflared messages that take values put them where the table does', () => {
    const cases: [string, string][] = [
      [Messages.CLOUDFLARED_DOWNLOADING('2.0', 7), 'Downloading cloudflared 2.0 — 7%'],
      [Messages.CLOUDFLARED_DOWNLOADED('2.0'), 'cloudflared 2.0 was downloaded and checked.'],
      [
        Messages.CLOUDFLARED_ERROR_CONNECTION('ECONNRESET'),
        "Could not download cloudflared: the connection failed (ECONNRESET). Check your network and VS Code's proxy settings.",
      ],
      [Messages.CLOUDFLARED_ERROR_STATUS(404), 'Could not download cloudflared: the server answered 404.'],
      [
        Messages.CLOUDFLARED_ERROR_STORAGE('/some/folder', 'EACCES'),
        'Could not save cloudflared: Tunnelfy cannot write to its storage folder, /some/folder (EACCES).',
      ],
      [
        Messages.CLOUDFLARED_ERROR_CANNOT_RUN('2.0', 'EACCES'),
        'cloudflared 2.0 was downloaded and checked, but this machine would not run it (EACCES). ' +
          'The storage folder may not allow programs to run. Install cloudflared yourself.',
      ],
      [Messages.CLOUDFLARED_ERROR_OTHER('TypeError'), 'Could not download cloudflared (TypeError).'],
      [
        Messages.CLOUDFLARED_ERROR_STORE_FAILED('EPERM'),
        "Could not store the downloaded cloudflared in Tunnelfy's storage folder (EPERM). " +
          'Another program may be holding or changing the file. Nothing was run.',
      ],
      [
        Messages.CLOUDFLARED_COPY_UNREADABLE('EACCES'),
        'Tunnelfy could not read the cloudflared it downloaded earlier (EACCES), so it did not run it. The file was left in place.',
      ],
      [
        Messages.CLOUDFLARED_COPY_WOULD_NOT_RUN('1.0', 'exit 1'),
        'cloudflared 1.0, which Tunnelfy downloaded earlier, would not run on this machine (exit 1). The file was left in place.',
      ],
      [
        Messages.CLOUDFLARED_WITHDRAWN_DOWNLOADING('1.0', '2.0', 50),
        'cloudflared 1.0 has been withdrawn, so Tunnelfy will not run it. Downloading 2.0 — 50%',
      ],
      [
        Messages.CLOUDFLARED_WITHDRAWN_FAILED('1.0', '2.0', 'the disk is full'),
        'cloudflared 1.0 has been withdrawn, and Tunnelfy could not download 2.0: the disk is full. Nothing was run.',
      ],
      [Messages.CLOUDFLARED_UPDATING('2.0', 0), 'Updating cloudflared to 2.0. Running tunnels are not affected. — 0%'],
      [Messages.CLOUDFLARED_UPDATED('2.0'), 'cloudflared was updated to 2.0. Tunnels started from now on use it.'],
      [
        Messages.CLOUDFLARED_UPDATE_FAILED('2.0', 'the disk is full', '1.0'),
        'Could not update cloudflared to 2.0: the disk is full. Tunnelfy is still using 1.0.',
      ],
      [Messages.CLOUDFLARED_FOUND_OWN('2.0', '/usr/bin/cloudflared'), 'Cloudflared 2.0 is installed at /usr/bin/cloudflared'],
      [Messages.CLOUDFLARED_FOUND_DOWNLOADED('2.0'), 'Tunnelfy is using its downloaded cloudflared 2.0'],
    ];
    for (const [actual, expected] of cases) {
      assert.strictEqual(actual, expected);
      assert.ok(!actual.includes('undefined'), actual);
    }
  });

  test('every kind of failed download has a reason, with or without a code', () => {
    const reasons: [Parameters<typeof Messages.CLOUDFLARED_FAILURE_REASON>[0]['kind'], string][] = [
      ['mismatch', 'the download did not match the expected checksum'],
      ['connection', 'the connection failed (X1)'],
      ['proxy', 'the proxy asked for a sign-in'],
      ['status', 'the server answered 503'],
      ['redirect', 'the server redirected to an address Tunnelfy does not accept'],
      ['disk-full', 'the disk is full'],
      ['storage', 'the storage folder cannot be written'],
      ['cannot-run', 'this machine would not run the new file'],
      ['store-failed', 'the new file could not be stored (X1)'],
      ['unreadable', 'the copy already there cannot be read (X1)'],
      ['other', 'X1'],
    ];
    for (const [kind, expected] of reasons) {
      const reason = Messages.CLOUDFLARED_FAILURE_REASON({ kind, code: 'X1', status: 503 });
      assert.strictEqual(reason, expected, kind);
      const bare = Messages.CLOUDFLARED_FAILURE_REASON({ kind });
      assert.ok(bare && !bare.includes('undefined') && !bare.includes('()'), `${kind}: ${bare}`);
    }
  });

  test('showInfo method calls vscode.window.showInformationMessage', async () => {
        const message = 'Test information message';
        await Messages.showInfo(message);
        
        sinon.assert.calledOnce(showInfoStub);
        sinon.assert.calledWith(showInfoStub, message);
    });

    test('showWarning method calls vscode.window.showWarningMessage', async () => {
        const message = 'Test warning message';
        const actionItem = 'Test Action';
        
        await Messages.showWarning(message, actionItem);
        
        sinon.assert.calledOnce(showWarningStub);
        sinon.assert.calledWith(showWarningStub, message, actionItem);
    });

    test('showError method calls vscode.window.showErrorMessage with string', async () => {
        const message = 'Test error message';
        const actionItem = 'Test Action';
        
        await Messages.showError(message, actionItem);
        
        sinon.assert.calledOnce(showErrorStub);
        sinon.assert.calledWith(showErrorStub, message, actionItem);
    });

    test('showError method calls vscode.window.showErrorMessage with object', async () => {
        const messageObj = { 
            message: 'Test error message', 
            detail: 'Test error details' 
        };
        const actionItem = 'Test Action';
        
        await Messages.showError(messageObj, actionItem);
        
        sinon.assert.calledOnce(showErrorStub);
        sinon.assert.calledWithExactly(showErrorStub, 'Test error message. Test error details', actionItem);
    });

    /** Everything handed to VS Code for one error message: the text and nothing hidden behind it */
    async function onScreen(message: Parameters<typeof Messages.showError>[0]): Promise<unknown[]> {
        await Messages.showError(message);
        return showErrorStub.lastCall.args;
    }

    test('every failed action says why, on screen', async () => {
        const cases: [(error: unknown) => string, string][] = [
            [Messages.ERROR_CREATE_PROFILE, 'Failed to create profile'],
            [Messages.ERROR_UPDATE_API_KEY, 'Failed to update API key'],
            [Messages.ERROR_DELETE_PROFILE, 'Failed to delete profile'],
            [Messages.ERROR_SET_ACTIVE_PROFILE, 'Failed to set active profile'],
            [Messages.ERROR_CREATE_TUNNEL, 'Failed to create tunnel'],
            [Messages.ERROR_DELETE_TUNNEL, 'Failed to delete tunnel'],
            [Messages.ERROR_START_TUNNEL, 'Failed to start tunnel'],
            [Messages.ERROR_STOP_TUNNEL, 'Failed to stop tunnel'],
            [Messages.ERROR_COPY_TOKEN, 'Failed to copy token'],
            [Messages.ERROR_COPY_URL, 'Failed to copy tunnel URL'],
            [Messages.ERROR_GENERATE_DOCKER_COMPOSE, 'Failed to generate Docker Compose file'],
            [Messages.ERROR_GENERATE_SYSTEM_SERVICE, 'Failed to generate system service file'],
            [Messages.ERROR_GENERATE_SERVICE, 'Failed to generate service file'],
            [Messages.ERROR_GENERIC, 'An error occurred'],
            [Messages.ERROR_REFRESH_TUNNELS, 'Failed to refresh tunnel list'],
            [Messages.TUNNEL_LIST_FAILED, 'Could not load tunnels from Cloudflare'],
        ];
        for (const [factory, what] of cases) {
            assert.deepStrictEqual(await onScreen(factory(new Error('boom'))), [`${what}: boom`]);
        }
    });

    test('a reason has no "Error: " in front of it, and an empty one is left out', async () => {
        assert.deepStrictEqual(await onScreen(Messages.ERROR_GENERIC('Error: boom')), ['An error occurred: boom']);
        assert.deepStrictEqual(await onScreen(Messages.ERROR_GENERIC(new Error('Error: boom'))), ['An error occurred: boom']);
        assert.deepStrictEqual(await onScreen(Messages.ERROR_CREATE_TUNNEL(new Error())), ['Failed to create tunnel']);
    });

    test('advice follows its message as a sentence, on screen', async () => {
        const cases: [Parameters<typeof Messages.showError>[0], string][] = [
            [
                Messages.QUICK_TUNNEL_CONNECTION_ERROR,
                'Failed to connect to Cloudflare. Please check your internet connection and try again.',
            ],
            [
                Messages.QUICK_TUNNEL_RATE_LIMIT,
                'Rate limit exceeded for quick tunnels. Please wait a few minutes before trying again. ' +
                    'Cloudflare limits the number of quick tunnels you can create in a short time period.',
            ],
            [
                Messages.QUICK_TUNNEL_PORT_IN_USE(8080),
                'Port 8080 is already in use. Another application or tunnel might be using this port. ' +
                    'Please choose a different port.',
            ],
            [
                Messages.TUNNEL_STOP_FAILED('web', 'kill-error: EPERM'),
                'Failed to stop tunnel "web". Reason: kill-error: EPERM',
            ],
        ];
        for (const [message, expected] of cases) {
            assert.deepStrictEqual(await onScreen(message), [expected]);
        }
    });

    // Errors raised by the runtime itself, so that the text they quote is the real one. The values
    // are made up.
    suite('a reason that may hold a secret is not shown', () => {
        const thrownBy = async (action: () => unknown): Promise<Error> => {
            try {
                await action();
            } catch (error) {
                return error as Error;
            }
            return assert.fail('nothing was thrown');
        };

        const apiService = () =>
            new CloudflareApiService({} as vscode.ExtensionContext, {
                getActiveProfile: async () => 'profile',
                getProfileAccountId: async () => '0123456789abcdef0123456789abcdef',
            } as any);

        /** `secret` is in the error, and the screen has the headline alone */
        async function assertWithheld(
            error: Error,
            secret: string,
            factory: (error: unknown) => string,
            headline: string,
        ): Promise<void> {
            assert.ok(error.message.includes(secret), `the error does not quote it: ${error.message}`);
            assert.deepStrictEqual(await onScreen(factory(error)), [headline]);
        }

        test('an API key that cannot be sent as a header', async () => {
            const api = apiService();
            await api.setApiKey('made-up\nkey');
            // Refused before anything is sent
            const error = await thrownBy(() => api.listAccounts());
            await assertWithheld(error, 'made-up', Messages.ERROR_CREATE_PROFILE, 'Failed to create profile');
        });

        test('a token in a response that is not JSON', async () => {
            sinon.stub(globalThis, 'fetch').resolves(
                new Response('{"result":SECRETTOKEN}', { headers: { 'content-type': 'application/json' } }),
            );
            const api = apiService();
            await api.setApiKey('made-up-key');
            const error = await thrownBy(() => api.getTunnelToken('tunnel-id'));
            await assertWithheld(error, 'SECRET', Messages.ERROR_COPY_TOKEN, 'Failed to copy token');
        });

        test('a token the child process environment refuses', async () => {
            // Refused before anything is started
            const error = await thrownBy(() =>
                cp.spawn(process.execPath, [], { env: { TUNNEL_TOKEN: 'made-up-token\u0000' } }),
            );
            await assertWithheld(error, 'made-up-token', Messages.ERROR_START_TUNNEL, 'Failed to start tunnel');
        });

        const quoted: [string, string][] = [
            ['a tunnel token', 'eyJhIjoiMTIzIn0'],
            ['a key as long as an API token', 'k'.repeat(37)],
            ['a password in a URL', 'http://me:hunter2@localhost:8080'],
            ['a short Bearer header', 'Bearer abc'],
        ];
        for (const [name, secret] of quoted) {
            test(`${name}, wherever it is quoted`, async () => {
                await assertWithheld(
                    new Error(`refused: ${secret}`),
                    secret,
                    Messages.ERROR_GENERATE_SERVICE,
                    'Failed to generate service file',
                );
                assert.deepStrictEqual(await onScreen(Messages.ERROR_GENERIC(`refused: ${secret}`)), ['An error occurred']);
            });
        }

        test('a parse error that a wrapper copied or carries', async () => {
            const cause = await thrownBy(() => JSON.parse('{"result":XQZTOKEN}'));
            // The first two lose the name; the last two keep it only on the cause
            const wrapped = [
                new Error(`Could not read the answer: ${cause}`),
                new Error('Could not read the answer', { cause: new Error(cause.message) }),
                new Error(cause.message.slice(0, 40), { cause }),
                new Error('Could not write', { cause: new Error('Could not read', { cause }) }),
            ];
            for (const error of wrapped) {
                assert.deepStrictEqual(await onScreen(Messages.ERROR_GENERATE_SERVICE(error)), [
                    'Failed to generate service file',
                ]);
            }
        });

        test('the address of a quick tunnel does not count as a key', async () => {
            const reason = 'No answer from https://rural-hearings-concentrations-distributed.trycloudflare.com';
            assert.deepStrictEqual(await onScreen(Messages.ERROR_GENERIC(new Error(reason))), [
                `An error occurred: ${reason}`,
            ]);
        });

        test('the ids in a request that timed out are still shown', async () => {
            const reason =
                'Cloudflare API request timed out after 15s: GET /accounts/0123456789abcdef0123456789abcdef' +
                '/cfd_tunnel/123e4567-e89b-12d3-a456-426614174000/token';
            assert.deepStrictEqual(await onScreen(Messages.ERROR_COPY_TOKEN(new Error(reason))), [
                `Failed to copy token: ${reason}`,
            ]);
        });
    });

    test('showModal method calls vscode.window.showWarningMessage with modal option', async () => {
        const message = 'Test modal message';
        const actionItem = 'Test Action';
        
        await Messages.showModal(message, actionItem);
        
        sinon.assert.calledOnce(showWarningStub);
        sinon.assert.calledWith(
            showWarningStub, 
            message, 
            { modal: true }, 
            actionItem
        );
    });

    test('showModal method calls vscode.window.showWarningMessage with object and modal option', async () => {
        const messageObj = { 
            message: 'Test modal message', 
            detail: 'Test modal details' 
        };
        const actionItem = 'Test Action';
        
        await Messages.showModal(messageObj, actionItem);
        
        sinon.assert.calledOnce(showWarningStub);
        sinon.assert.calledWith(
            showWarningStub, 
            messageObj.message, 
            { modal: true, detail: messageObj.detail }, 
            actionItem
        );
    });
});
